import { randomUUID } from "node:crypto";
import os from "node:os";
import { backoffMs, classifyError, shouldRetry } from "./errors.js";
import type { QueueName } from "./graph.js";
import { claimNext, completeNode, failNode, renewLease, sweep, type ClaimedNode, type GraphPatch } from "./store.js";

/**
 * Executor: claims ready steps from the nodes table, runs their handlers, and records
 * the outcome. Many workers (in one or several processes) can run at once; Postgres
 * row locks make sure each step attempt goes to exactly one of them.
 *
 * - Leases: a claimed step is held for leaseMs and renewed every leaseMs / 3 while
 *   its handler runs. If the process dies, the lease runs out and the watchdog puts
 *   the step back in the queue for another worker.
 * - Retries per error class (see errors.ts), with exponential backoff.
 * - Watchdog: every watchdogMs, one worker (advisory lock) reclaims expired leases,
 *   fails steps running past the maximum step time, and fails stalled runs.
 * - Idle: with no scheduled work anywhere, the worker stops querying the database
 *   (so a serverless database can suspend) until wake() is called, e.g. by the API
 *   after scheduling work, unless idlePollMs is set.
 */

/** Runs one step. A planned run's step may return a graph patch, applied when the step completes. */
export type NodeHandler = (node: ClaimedNode) => Promise<void | GraphPatch | null>;

export interface WorkerOptions {
  handlers: Record<string, NodeHandler>;
  workerId?: string;
  /** Parallel steps per queue. */
  concurrency?: Partial<Record<QueueName, number>>;
  /** Most steps of one run running at once. */
  perRunLimit?: number;
  leaseMs?: number;
  /** Poll interval while there is scheduled work (for retries after backoff and other processes). */
  pollMs?: number;
  /** Poll interval with no scheduled work; 0 = sleep until wake(). */
  idlePollMs?: number;
  watchdogMs?: number;
  nodeMaxRuntimeMs?: number;
  stallMs?: number;
  /** First retry delay; doubles per attempt. */
  retryBaseMs?: number;
}

const QUEUES: QueueName[] = ["llm", "render", "io"];

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Worker settings from VV_* environment variables. */
export function workerOptionsFromEnv(): Omit<WorkerOptions, "handlers"> {
  return {
    concurrency: {
      llm: envNumber("VV_WORKER_LLM_CONCURRENCY", 6),
      render: envNumber("VV_WORKER_RENDER_CONCURRENCY", envNumber("VV_SANDBOX_SLOTS", 2)),
      io: envNumber("VV_WORKER_IO_CONCURRENCY", 4),
    },
    perRunLimit: envNumber("VV_RUN_MAX_PARALLEL", 3),
    leaseMs: envNumber("VV_LEASE_MS", 60_000),
    pollMs: envNumber("VV_WORKER_POLL_MS", 2_000),
    idlePollMs: envNumber("VV_WORKER_IDLE_POLL_MS", 0),
    watchdogMs: envNumber("VV_WATCHDOG_MS", 30_000),
    nodeMaxRuntimeMs: envNumber("VV_STEP_MAX_MS", 3 * 60 * 60_000),
    stallMs: envNumber("VV_RUN_STALL_MS", 30 * 60_000),
    retryBaseMs: envNumber("VV_RETRY_BASE_MS", 5_000),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Retries a database write a few times: the step's work is done and should not be lost to a blip. */
async function persist<T>(what: string, fn: () => Promise<T>): Promise<T | undefined> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 4) {
        console.error(`[Worker] could not record ${what}; the lease will expire and the step will run again.`, errorMessage(e));
        return undefined;
      }
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
}

export class PipelineWorker {
  readonly id: string;
  private readonly opts: Required<Omit<WorkerOptions, "workerId" | "concurrency">> & { concurrency: Record<QueueName, number> };
  private readonly inFlight: Record<QueueName, number> = { llm: 0, render: 0, io: 0 };
  private readonly jobs = new Set<Promise<void>>();
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private tickAgain = false;
  private stopping = false;
  private lastSweepAt = 0;
  /** Whether scheduled work may exist (true until a sweep says otherwise). */
  private workMayExist = true;

  constructor(options: WorkerOptions) {
    const env = workerOptionsFromEnv();
    this.id = options.workerId ?? `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    this.opts = {
      handlers: options.handlers,
      concurrency: { ...(env.concurrency as Record<QueueName, number>), ...options.concurrency },
      perRunLimit: options.perRunLimit ?? env.perRunLimit!,
      leaseMs: options.leaseMs ?? env.leaseMs!,
      pollMs: options.pollMs ?? env.pollMs!,
      idlePollMs: options.idlePollMs ?? env.idlePollMs!,
      watchdogMs: options.watchdogMs ?? env.watchdogMs!,
      nodeMaxRuntimeMs: options.nodeMaxRuntimeMs ?? env.nodeMaxRuntimeMs!,
      stallMs: options.stallMs ?? env.stallMs!,
      retryBaseMs: options.retryBaseMs ?? env.retryBaseMs!,
    };
  }

  start(): void {
    registry().add(this);
    console.log(`[Worker] ${this.id} started (llm ${this.opts.concurrency.llm}, render ${this.opts.concurrency.render}, io ${this.opts.concurrency.io}).`);
    this.wake();
  }

  /** New work may exist: look now. */
  wake(): void {
    if (this.stopping) return;
    this.workMayExist = true;
    this.schedule(0);
  }

  /** Stops claiming; waits up to graceMs for running steps. Unfinished ones are retried after their lease expires. */
  async stop(graceMs = 60_000): Promise<void> {
    this.stopping = true;
    clearTimeout(this.timer);
    registry().delete(this);
    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.jobs]),
      new Promise((r) => { timeout = setTimeout(r, graceMs); }),
    ]);
    clearTimeout(timeout);
  }

  get running(): number {
    return QUEUES.reduce((n, q) => n + this.inFlight[q], 0);
  }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), ms);
  }

  private async tick(): Promise<void> {
    if (this.ticking) {
      this.tickAgain = true;
      return;
    }
    this.ticking = true;
    try {
      do {
        this.tickAgain = false;
        if (Date.now() - this.lastSweepAt >= this.opts.watchdogMs) {
          this.lastSweepAt = Date.now();
          const s = await sweep({ nodeMaxRuntimeMs: this.opts.nodeMaxRuntimeMs, stallMs: this.opts.stallMs });
          this.workMayExist = s.activeRuns;
          if (s.reclaimed || s.hung || s.stalled) {
            console.warn(`[Watchdog] requeued ${s.reclaimed} step(s), failed ${s.hung} hung step(s), failed ${s.stalled} stalled run(s).`);
          }
        }
        await this.pump();
      } while (this.tickAgain && !this.stopping);
    } catch (e) {
      console.error("[Worker] database error:", errorMessage(e));
    } finally {
      this.ticking = false;
      if (!this.stopping) {
        const busy = this.running > 0 || this.workMayExist;
        const next = busy ? this.opts.pollMs : this.opts.idlePollMs;
        if (next > 0) this.schedule(next);
      }
    }
  }

  private async pump(): Promise<void> {
    for (const queue of QUEUES) {
      while (!this.stopping && this.inFlight[queue] < this.opts.concurrency[queue]) {
        const node = await claimNext(queue, this.id, this.opts.leaseMs, this.opts.perRunLimit);
        if (!node) break;
        this.workMayExist = true;
        this.launch(node);
      }
    }
  }

  private launch(node: ClaimedNode): void {
    this.inFlight[node.queue]++;
    const job = this.execute(node).finally(() => {
      this.inFlight[node.queue]--;
      this.jobs.delete(job);
      if (!this.stopping) this.schedule(0); // the next steps may be ready now
    });
    this.jobs.add(job);
  }

  private async execute(node: ClaimedNode): Promise<void> {
    const label = `${node.runId.slice(0, 8)}/${node.nodeId}#${node.attempt}`;
    const heartbeat = setInterval(() => {
      renewLease(node, this.opts.leaseMs)
        .then((held) => {
          if (!held) console.warn(`[Worker] ${label} no longer holds its step (rescheduled or taken over).`);
        })
        .catch((e) => console.warn(`[Worker] ${label} lease renewal failed:`, errorMessage(e)));
    }, Math.max(1000, Math.floor(this.opts.leaseMs / 3)));

    try {
      const handler = this.opts.handlers[node.route];
      if (!handler) throw new Error(`No handler for route "${node.route}".`);
      console.log(`[Worker] ${label} started.`);
      const patch = await handler(node);
      const recorded = await persist(`${label} success`, () => completeNode(node, patch || null));
      if (recorded === false) console.warn(`[Worker] ${label} finished, but the step was rescheduled meanwhile; result kept, state unchanged.`);
      else if (recorded) console.log(`[Worker] ${label} succeeded.`);
    } catch (err) {
      const cls = classifyError(err);
      const retry = shouldRetry(cls, node.attempt, node.maxAttempts);
      const delay = retry ? backoffMs(node.attempt, this.opts.retryBaseMs) : null;
      console.warn(`[Worker] ${label} failed (${cls})${retry ? `, retrying in ${Math.round(delay! / 1000)}s` : ""}: ${errorMessage(err).slice(0, 300)}`);
      await persist(`${label} failure`, () => failNode(node, { message: errorMessage(err), cls }, delay));
    } finally {
      clearInterval(heartbeat);
    }
  }
}

function registry(): Set<PipelineWorker> {
  const g = globalThis as { __vvWorkers?: Set<PipelineWorker> };
  return (g.__vvWorkers ??= new Set());
}

/** Wakes the workers of this process. Returns false if this process has none. */
export function wakeWorkers(): boolean {
  const workers = registry();
  for (const w of workers) w.wake();
  return workers.size > 0;
}
