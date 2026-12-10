import type pg from "pg";
import { getPool, withTx, type Db } from "../db/pool.js";
import { RunBusyError, RunNotFoundError, type ErrorClass } from "./errors.js";
import { chainEdges, NODE_DEFS, PHASE_IDS, RUN_ALL_CHAIN, type ExportPhaseId, type QueueName } from "./graph.js";

/**
 * Run and step state in Postgres. Every state change of a step happens in one
 * transaction together with its history event and its effect on other steps
 * (unlocking the next step, or unscheduling the rest after a failure), so a crash
 * can never leave a half-applied transition.
 *
 * Step lifecycle:
 *   idle -> pending (scheduled, waiting for earlier steps) -> ready (queued)
 *        -> running (claimed by a worker, held by a lease) -> succeeded | failed
 *   running -> ready  on a retryable error (after a backoff) or when the lease expires
 */

export type NodeStatus = "idle" | "pending" | "ready" | "running" | "succeeded" | "failed";
export type RunStatus = "idle" | "active" | "failed";
export type Actor = "api" | "executor" | "watchdog" | "system";

export interface RunRow {
  run_id: string;
  created_at: Date;
  input: unknown;
  artifacts: Record<string, string | undefined>;
  status: RunStatus;
  priority: number;
  activated_at: Date | null;
  last_progress_at: Date;
}

export interface NodeRow {
  run_id: string;
  node_id: string;
  route: string;
  queue: QueueName;
  status: NodeStatus;
  generation: number;
  attempts: number;
  max_attempts: number;
  pending_deps: number;
  input: Record<string, unknown>;
  available_at: Date;
  lease_owner: string | null;
  lease_until: Date | null;
  started_at: Date | null;
  finished_at: Date | null;
  last_error: string | null;
  last_error_class: string | null;
}

/** Identifies one claimed attempt of a step. Stale attempts can't change anything. */
export interface NodeToken {
  runId: string;
  nodeId: string;
  generation: number;
  attempt: number;
}

export interface ClaimedNode extends NodeToken {
  route: string;
  queue: QueueName;
  maxAttempts: number;
  input: Record<string, unknown>;
}

const MAX_ERROR_CHARS = 20_000;

export async function appendEvent(
  db: Db,
  runId: string,
  kind: string,
  actor: Actor,
  nodeId: string | null = null,
  data: Record<string, unknown> = {}
): Promise<void> {
  await db.query(
    "INSERT INTO graph_events (run_id, kind, node_id, actor, data) VALUES ($1, $2, $3, $4, $5)",
    [runId, kind, nodeId, actor, JSON.stringify(data)]
  );
}

// ---- runs ----------------------------------------------------------------------

export interface InitialNodeState {
  status: NodeStatus;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

/** Creates a run with all its steps (idle) and the Generate chain. Returns false if it exists. */
export async function insertRun(
  runId: string,
  input: unknown,
  opts: { createdAt?: string; artifacts?: Record<string, unknown>; nodes?: Partial<Record<ExportPhaseId, InitialNodeState>>; actor?: Actor } = {}
): Promise<boolean> {
  return await withTx(async (c) => {
    const inserted = await c.query(
      `INSERT INTO runs (run_id, created_at, input, artifacts)
       VALUES ($1, coalesce($2::timestamptz, now()), $3, $4)
       ON CONFLICT (run_id) DO NOTHING`,
      [runId, opts.createdAt ?? null, JSON.stringify(input), JSON.stringify(opts.artifacts ?? {})]
    );
    if (inserted.rowCount === 0) return false;

    const nodes = PHASE_IDS.map((id) => {
      const def = NODE_DEFS[id];
      const init = opts.nodes?.[id];
      return {
        node_id: id,
        route: def.route,
        queue: def.queue,
        max_attempts: def.maxAttempts,
        status: init?.status ?? "idle",
        started_at: init?.startedAt ?? null,
        finished_at: init?.finishedAt ?? null,
        last_error: init?.error?.slice(0, MAX_ERROR_CHARS) ?? null,
      };
    });
    await c.query(
      `INSERT INTO nodes (run_id, node_id, route, queue, max_attempts, status, started_at, finished_at, last_error)
       SELECT $1, x.node_id, x.route, x.queue, x.max_attempts, x.status, x.started_at, x.finished_at, x.last_error
       FROM jsonb_to_recordset($2::jsonb) AS x(node_id text, route text, queue text, max_attempts int, status text,
                                               started_at timestamptz, finished_at timestamptz, last_error text)`,
      [runId, JSON.stringify(nodes)]
    );
    const edges = chainEdges(RUN_ALL_CHAIN).map(([from_node, to_node]) => ({ from_node, to_node }));
    await c.query(
      `INSERT INTO edges (run_id, from_node, to_node)
       SELECT $1, x.from_node, x.to_node FROM jsonb_to_recordset($2::jsonb) AS x(from_node text, to_node text)`,
      [runId, JSON.stringify(edges)]
    );
    await appendEvent(c, runId, "run_created", opts.actor ?? "api");
    return true;
  });
}

export async function getRunWithNodes(runId: string): Promise<{ run: RunRow; nodes: NodeRow[] }> {
  const pool = getPool();
  const [runs, nodes] = await Promise.all([
    pool.query<RunRow>("SELECT * FROM runs WHERE run_id = $1", [runId]),
    pool.query<NodeRow>("SELECT * FROM nodes WHERE run_id = $1", [runId]),
  ]);
  const run = runs.rows[0];
  if (!run) throw new RunNotFoundError(runId);
  return { run, nodes: nodes.rows };
}

export async function listRunsWithNodes(limit = 200): Promise<Array<{ run: RunRow; nodes: NodeRow[] }>> {
  const pool = getPool();
  const runs = await pool.query<RunRow>("SELECT * FROM runs ORDER BY created_at DESC LIMIT $1", [limit]);
  if (runs.rows.length === 0) return [];
  const nodes = await pool.query<NodeRow>("SELECT * FROM nodes WHERE run_id = ANY($1::uuid[])", [
    runs.rows.map((r) => r.run_id),
  ]);
  const byRun = new Map<string, NodeRow[]>();
  for (const n of nodes.rows) byRun.set(n.run_id, [...(byRun.get(n.run_id) ?? []), n]);
  return runs.rows.map((run) => ({ run, nodes: byRun.get(run.run_id) ?? [] }));
}

export async function listRunIds(): Promise<Set<string>> {
  const { rows } = await getPool().query<{ run_id: string }>("SELECT run_id FROM runs");
  return new Set(rows.map((r) => r.run_id));
}

/** Merges artifact paths into the run (keys not in the patch are kept). */
export async function mergeArtifacts(runId: string, patch: Record<string, string | undefined>): Promise<void> {
  const res = await getPool().query("UPDATE runs SET artifacts = artifacts || $2::jsonb WHERE run_id = $1", [
    runId,
    JSON.stringify(patch),
  ]);
  if (res.rowCount === 0) throw new RunNotFoundError(runId);
}

// ---- scheduling ----------------------------------------------------------------

/**
 * Schedules steps of a run. "run_all" schedules every Generate-chain step that has
 * not succeeded yet, each waiting for the earlier ones; a list schedules just those
 * steps, on their own. Refused while the run already has scheduled work.
 * Returns the new generation of each scheduled step.
 */
export async function activate(
  runId: string,
  target: "run_all" | ExportPhaseId[],
  opts: { inputs?: Partial<Record<ExportPhaseId, Record<string, unknown>>>; actor?: Actor } = {}
): Promise<Record<string, number>> {
  return await withTx(async (c) => {
    const run = await c.query("SELECT run_id FROM runs WHERE run_id = $1 FOR UPDATE", [runId]);
    if (run.rowCount === 0) throw new RunNotFoundError(runId);
    const busy = await c.query(
      "SELECT 1 FROM nodes WHERE run_id = $1 AND status IN ('pending', 'ready', 'running') LIMIT 1",
      [runId]
    );
    if (busy.rowCount) throw new RunBusyError(runId);

    const cascade = target === "run_all";
    let ids: string[];
    if (target === "run_all") {
      const { rows } = await c.query<{ node_id: string }>(
        "SELECT node_id FROM nodes WHERE run_id = $1 AND node_id = ANY($2::text[]) AND status <> 'succeeded'",
        [runId, RUN_ALL_CHAIN]
      );
      ids = rows.map((r) => r.node_id);
    } else {
      ids = [...new Set(target)];
    }
    if (ids.length === 0) return {};

    const scheduled = await c.query<{ node_id: string; generation: number }>(
      `UPDATE nodes n SET
         status = 'pending', generation = n.generation + 1, attempts = 0,
         input = coalesce($3::jsonb -> n.node_id, '{}'::jsonb),
         pending_deps = CASE WHEN $4::boolean THEN (
           SELECT count(*) FROM edges e
           WHERE e.run_id = n.run_id AND e.to_node = n.node_id AND e.from_node = ANY($2::text[])
         )::int ELSE 0 END,
         available_at = now(), lease_owner = NULL, lease_until = NULL,
         started_at = NULL, finished_at = NULL, last_error = NULL, last_error_class = NULL
       WHERE n.run_id = $1 AND n.node_id = ANY($2::text[])
       RETURNING n.node_id, n.generation`,
      [runId, ids, JSON.stringify(opts.inputs ?? {}), cascade]
    );
    const ready = await c.query<{ node_id: string }>(
      "UPDATE nodes SET status = 'ready' WHERE run_id = $1 AND status = 'pending' AND pending_deps = 0 RETURNING node_id",
      [runId]
    );
    await c.query("UPDATE runs SET status = 'active', activated_at = now(), last_progress_at = now() WHERE run_id = $1", [runId]);
    await appendEvent(c, runId, "run_activated", opts.actor ?? "api", null, { nodes: ids, cascade });
    for (const r of ready.rows) await appendEvent(c, runId, "node_ready", opts.actor ?? "api", r.node_id);

    return Object.fromEntries(scheduled.rows.map((r) => [r.node_id, r.generation]));
  });
}

/** Claims the next ready step of a queue (highest priority run first) and leases it. */
export async function claimNext(
  queue: QueueName,
  workerId: string,
  leaseMs: number,
  perRunLimit: number
): Promise<ClaimedNode | null> {
  return await withTx(async (c) => {
    const { rows } = await c.query<{
      run_id: string; node_id: string; route: string; queue: QueueName;
      generation: number; attempts: number; max_attempts: number; input: Record<string, unknown>;
    }>(
      `UPDATE nodes n SET
         status = 'running', attempts = n.attempts + 1, lease_owner = $2,
         lease_until = now() + make_interval(secs => $3::double precision / 1000), started_at = now()
       FROM (
         SELECT c.run_id, c.node_id FROM nodes c JOIN runs r ON r.run_id = c.run_id
         WHERE c.queue = $1 AND c.status = 'ready' AND c.available_at <= now()
           AND (SELECT count(*) FROM nodes x WHERE x.run_id = c.run_id AND x.status = 'running') < $4
         ORDER BY r.priority DESC, c.available_at, r.created_at
         LIMIT 1
         FOR UPDATE OF c SKIP LOCKED
       ) pick
       WHERE n.run_id = pick.run_id AND n.node_id = pick.node_id
       RETURNING n.run_id, n.node_id, n.route, n.queue, n.generation, n.attempts, n.max_attempts, n.input`,
      [queue, workerId, leaseMs, perRunLimit]
    );
    const row = rows[0];
    if (!row) return null;
    await appendEvent(c, row.run_id, "node_started", "executor", row.node_id, { attempt: row.attempts, worker: workerId });
    return {
      runId: row.run_id,
      nodeId: row.node_id,
      generation: row.generation,
      attempt: row.attempts,
      route: row.route,
      queue: row.queue,
      maxAttempts: row.max_attempts,
      input: row.input,
    };
  });
}

/** Matches only the attempt that holds the step (a re-run or a newer schedule wins). */
const OWNS = "run_id = $1 AND node_id = $2 AND generation = $3 AND attempts = $4 AND status IN ('running', 'ready')";
const ownerArgs = (t: NodeToken) => [t.runId, t.nodeId, t.generation, t.attempt];

/** Extends the lease; false when the attempt no longer holds the step. */
export async function renewLease(token: NodeToken, leaseMs: number): Promise<boolean> {
  const res = await getPool().query(
    `UPDATE nodes SET lease_until = now() + make_interval(secs => $5::double precision / 1000)
     WHERE ${OWNS} AND status = 'running'`,
    [...ownerArgs(token), leaseMs]
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Serializes state changes of one run: without it, two steps finishing at the same
 * moment could each still see the other as running, and the run would never end.
 */
async function lockRun(c: pg.PoolClient, runId: string): Promise<void> {
  await c.query("SELECT 1 FROM runs WHERE run_id = $1 FOR UPDATE", [runId]);
}

/** Marks the step succeeded and queues the steps that were waiting only for it. */
export async function completeNode(token: NodeToken): Promise<boolean> {
  return await withTx(async (c) => {
    await lockRun(c, token.runId);
    const done = await c.query(
      `UPDATE nodes SET status = 'succeeded', finished_at = now(), lease_owner = NULL, lease_until = NULL,
         last_error = NULL, last_error_class = NULL
       WHERE ${OWNS}`,
      ownerArgs(token)
    );
    if (done.rowCount === 0) return false;
    await appendEvent(c, token.runId, "node_succeeded", "executor", token.nodeId, { attempt: token.attempt });

    await c.query(
      `UPDATE nodes n SET pending_deps = n.pending_deps - 1
       FROM edges e
       WHERE e.run_id = $1 AND e.from_node = $2 AND n.run_id = $1 AND n.node_id = e.to_node AND n.status = 'pending'`,
      [token.runId, token.nodeId]
    );
    const ready = await c.query<{ node_id: string }>(
      `UPDATE nodes SET status = 'ready', available_at = now()
       WHERE run_id = $1 AND status = 'pending' AND pending_deps <= 0 RETURNING node_id`,
      [token.runId]
    );
    for (const r of ready.rows) await appendEvent(c, token.runId, "node_ready", "executor", r.node_id);
    await recomputeRunStatus(c, token.runId, "executor");
    return true;
  });
}

/**
 * Records a failed attempt. With retryInMs the step goes back to the queue after
 * that delay; without it the step fails for good, the steps waiting on it are
 * unscheduled, and the run ends as failed once nothing else is running.
 */
export async function failNode(
  token: NodeToken,
  error: { message: string; cls: ErrorClass },
  retryInMs: number | null
): Promise<boolean> {
  const message = error.message.slice(0, MAX_ERROR_CHARS);
  return await withTx(async (c) => {
    await lockRun(c, token.runId);
    if (retryInMs !== null) {
      const res = await c.query(
        `UPDATE nodes SET status = 'ready', lease_owner = NULL, lease_until = NULL,
           available_at = now() + make_interval(secs => $5::double precision / 1000),
           last_error = $6, last_error_class = $7
         WHERE ${OWNS}`,
        [...ownerArgs(token), retryInMs, message, error.cls]
      );
      if (res.rowCount === 0) return false;
      await appendEvent(c, token.runId, "node_failed", "executor", token.nodeId, {
        attempt: token.attempt, class: error.cls, retryable: true, retryInMs, message: message.slice(0, 500),
      });
      await c.query("UPDATE runs SET last_progress_at = now() WHERE run_id = $1", [token.runId]);
      return true;
    }

    const res = await c.query(
      `UPDATE nodes SET status = 'failed', finished_at = now(), lease_owner = NULL, lease_until = NULL,
         last_error = $5, last_error_class = $6
       WHERE ${OWNS}`,
      [...ownerArgs(token), message, error.cls]
    );
    if (res.rowCount === 0) return false;
    await appendEvent(c, token.runId, "node_failed", "executor", token.nodeId, {
      attempt: token.attempt, class: error.cls, retryable: false, message: message.slice(0, 500),
    });
    await unscheduleDescendants(c, token.runId, token.nodeId, "executor");
    await recomputeRunStatus(c, token.runId, "executor");
    return true;
  });
}

/** Steps waiting (directly or not) on a failed step can't run: put them back to idle. */
async function unscheduleDescendants(c: pg.PoolClient, runId: string, nodeId: string, actor: Actor): Promise<void> {
  const { rows } = await c.query<{ node_id: string }>(
    `WITH RECURSIVE d(node_id) AS (
       SELECT to_node FROM edges WHERE run_id = $1 AND from_node = $2
       UNION
       SELECT e.to_node FROM edges e JOIN d ON e.from_node = d.node_id WHERE e.run_id = $1
     )
     UPDATE nodes SET status = 'idle', pending_deps = 0
     WHERE run_id = $1 AND status = 'pending' AND node_id IN (SELECT node_id FROM d)
     RETURNING node_id`,
    [runId, nodeId]
  );
  for (const r of rows) await appendEvent(c, runId, "node_unscheduled", actor, r.node_id, { because: nodeId });
}

/** active while any step is scheduled; then failed if a step of this activation failed, else idle. */
async function recomputeRunStatus(c: pg.PoolClient, runId: string, actor: Actor): Promise<RunStatus> {
  await lockRun(c, runId);
  const before = await c.query<{ status: RunStatus }>("SELECT status FROM runs WHERE run_id = $1", [runId]);
  const { rows } = await c.query<{ status: RunStatus }>(
    `UPDATE runs r SET last_progress_at = now(), status = CASE
       WHEN EXISTS (SELECT 1 FROM nodes WHERE run_id = r.run_id AND status IN ('pending', 'ready', 'running')) THEN 'active'
       WHEN EXISTS (SELECT 1 FROM nodes WHERE run_id = r.run_id AND status = 'failed'
                    AND finished_at >= coalesce(r.activated_at, '-infinity'::timestamptz)) THEN 'failed'
       ELSE 'idle' END
     WHERE run_id = $1 RETURNING status`,
    [runId]
  );
  const status = rows[0]?.status ?? "idle";
  if (before.rows[0]?.status === "active" && status !== "active") {
    await appendEvent(c, runId, "run_finished", actor, null, { status });
  }
  return status;
}

// ---- watchdog ------------------------------------------------------------------

const SWEEP_LOCK = 727_274_002;

export interface SweepResult {
  /** Steps whose worker stopped responding, put back in the queue (or failed if out of tries). */
  reclaimed: number;
  /** Steps that ran past the maximum step time, failed. */
  hung: number;
  /** Runs with scheduled work that can no longer progress, failed. */
  stalled: number;
  /** Whether any run still has scheduled work. */
  activeRuns: boolean;
}

export async function sweep(opts: { nodeMaxRuntimeMs: number; stallMs: number }): Promise<SweepResult> {
  return await withTx(async (c) => {
    const result: SweepResult = { reclaimed: 0, hung: 0, stalled: 0, activeRuns: false };
    const lock = await c.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock($1) AS ok", [SWEEP_LOCK]);
    if (lock.rows[0]?.ok) {
      // 1. Expired leases: the worker died or lost the database.
      const expired = await c.query<{ run_id: string; node_id: string; status: NodeStatus; attempts: number }>(
        `UPDATE nodes SET
           status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'ready' END,
           finished_at = CASE WHEN attempts >= max_attempts THEN now() ELSE NULL END,
           available_at = now(), lease_owner = NULL, lease_until = NULL,
           last_error = 'The worker running this step stopped responding (lease expired).',
           last_error_class = 'lease_expired'
         WHERE status = 'running' AND lease_until < now()
         RETURNING run_id, node_id, status, attempts`
      );
      for (const n of expired.rows) {
        await appendEvent(c, n.run_id, "node_lease_expired", "watchdog", n.node_id, { attempt: n.attempts, requeued: n.status === "ready" });
        if (n.status === "failed") {
          await unscheduleDescendants(c, n.run_id, n.node_id, "watchdog");
          await recomputeRunStatus(c, n.run_id, "watchdog");
        }
      }
      result.reclaimed = expired.rowCount ?? 0;

      // 2. Hung steps: alive (lease renewed) but running far longer than any step should.
      const hung = await c.query<{ run_id: string; node_id: string }>(
        `UPDATE nodes SET status = 'failed', finished_at = now(), lease_owner = NULL, lease_until = NULL,
           last_error = 'The step ran longer than the maximum step time and was stopped.', last_error_class = 'hung'
         WHERE status = 'running' AND started_at < now() - make_interval(secs => $1::double precision / 1000)
         RETURNING run_id, node_id`,
        [opts.nodeMaxRuntimeMs]
      );
      for (const n of hung.rows) {
        await appendEvent(c, n.run_id, "node_failed", "watchdog", n.node_id, { class: "hung", retryable: false });
        await unscheduleDescendants(c, n.run_id, n.node_id, "watchdog");
        await recomputeRunStatus(c, n.run_id, "watchdog");
      }
      result.hung = hung.rowCount ?? 0;

      // 3. Stalled runs: scheduled work, but nothing running or queued for a long time.
      const stalled = await c.query<{ run_id: string }>(
        `SELECT run_id FROM runs r
         WHERE status = 'active' AND last_progress_at < now() - make_interval(secs => $1::double precision / 1000)
           AND NOT EXISTS (SELECT 1 FROM nodes WHERE run_id = r.run_id AND status IN ('running', 'ready'))
         FOR UPDATE SKIP LOCKED`,
        [opts.stallMs]
      );
      for (const r of stalled.rows) {
        await c.query("UPDATE nodes SET status = 'idle', pending_deps = 0 WHERE run_id = $1 AND status = 'pending'", [r.run_id]);
        await c.query("UPDATE runs SET status = 'failed', last_progress_at = now() WHERE run_id = $1", [r.run_id]);
        await appendEvent(c, r.run_id, "run_stalled", "watchdog", null, { stallMs: opts.stallMs });
      }
      result.stalled = stalled.rowCount ?? 0;
    }
    const active = await c.query("SELECT 1 FROM runs WHERE status = 'active' LIMIT 1");
    result.activeRuns = (active.rowCount ?? 0) > 0;
    return result;
  });
}

/** Waits until a scheduled step finishes (or is replaced by a newer schedule). */
export async function waitForNode(
  runId: string,
  nodeId: string,
  generation: number,
  opts: { timeoutMs: number; pollMs?: number }
): Promise<NodeRow> {
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    const { rows } = await getPool().query<NodeRow>("SELECT * FROM nodes WHERE run_id = $1 AND node_id = $2", [runId, nodeId]);
    const node = rows[0];
    if (!node) throw new RunNotFoundError(runId);
    if (node.generation !== generation || ["succeeded", "failed", "idle"].includes(node.status)) return node;
    if (Date.now() > deadline) return node;
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 1500));
  }
}
