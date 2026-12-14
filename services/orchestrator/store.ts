import type pg from "pg";
import { settleRunHolds } from "../billing/credits.js";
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

export type NodeStatus =
  | "idle" | "pending" | "ready" | "running" | "succeeded" | "failed" | "superseded" | "skipped" | "cancelled";
export type RunStatus = "idle" | "active" | "failed";
export type Actor = "api" | "executor" | "watchdog" | "system" | "supervisor" | "user" | "compiler";
export type RunKind = "legacy" | "planned";

/** User-facing state of a planned run (the engine's RunStatus says whether work is scheduled). */
export type RunStage =
  | "UNDERSTANDING" | "NEEDS_INPUT" | "PLANNING" | "AWAITING_APPROVAL" | "BUILDING" | "DELIVERING"
  | "COMPLETED" | "FAILED" | "DISCARDED" | "CANCELLED";
export const TERMINAL_STAGES: RunStage[] = ["COMPLETED", "FAILED", "DISCARDED", "CANCELLED"];

export interface RunRow {
  run_id: string;
  created_at: Date;
  input: unknown;
  artifacts: Record<string, string | undefined>;
  status: RunStatus;
  priority: number;
  activated_at: Date | null;
  last_progress_at: Date;
  kind: RunKind;
  stage: RunStage | null;
  brief: unknown;
  plan_version: number | null;
  supervisor_calls: number;
  user_id: string | null;
  /** How the build is paid (set when the plan is approved; null before, and for scripts). */
  billing: "free" | "credits" | "admin" | null;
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
  scene_id: string | null;
  optional: boolean;
  created_at: Date;
}

/**
 * A change to a planned run's graph, applied in one transaction (usually together
 * with the completion of the step that produced it).
 * - supersede: steps replaced by a newer version; their edges are removed.
 * - skip: optional steps dropped; they count as done for the steps after them.
 * - addNodes / addEdges / removeEdges: new steps and dependencies.
 * New steps start pending and become ready once everything they depend on is done.
 */
export interface NewNode {
  nodeId: string;
  route: string;
  queue: QueueName;
  maxAttempts?: number;
  sceneId?: string | null;
  input?: Record<string, unknown>;
  optional?: boolean;
}

export interface GraphPatch {
  addNodes?: NewNode[];
  addEdges?: Array<[string, string]>;
  removeEdges?: Array<[string, string]>;
  supersede?: string[];
  skip?: string[];
  /** Set the run's user-facing stage. */
  stage?: RunStage;
  /** Extra history events (kind, data). */
  events?: Array<{ kind: string; nodeId?: string | null; data?: Record<string, unknown> }>;
  /** Emails to send, written to the outbox in the same transaction (deduplicated by key). */
  notify?: Array<{ kind: NotificationKind; key: string; data?: Record<string, unknown> }>;
}

export type NotificationKind = "video_ready" | "video_failed";

/** Live progress: every history event is announced on this channel as "<runId>:<seq>". */
export const RUN_EVENTS_CHANNEL = "vv_run_events";

/** Writes an email to the outbox (once per dedupe key); the notifier sends it after commit. */
export async function enqueueNotification(
  db: Db, runId: string, kind: NotificationKind, key: string, payload: Record<string, unknown> = {}
): Promise<void> {
  await db.query(
    `INSERT INTO notification_outbox (run_id, kind, dedupe_key, payload) VALUES ($1, $2, $3, $4)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [runId, kind, `${runId}:${key}`, JSON.stringify(payload)]
  );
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
  // The notification is delivered when the transaction commits (never for a rollback).
  await db.query(
    `WITH e AS (
       INSERT INTO graph_events (run_id, kind, node_id, actor, data) VALUES ($1, $2, $3, $4, $5) RETURNING seq
     )
     SELECT pg_notify('${RUN_EVENTS_CHANNEL}', $1::text || ':' || e.seq) FROM e`,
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

/**
 * Marks the step succeeded and queues the steps that were waiting only for it. A
 * planned run's step may also return a graph patch, applied in the same transaction.
 */
export async function completeNode(token: NodeToken, patch?: GraphPatch | null): Promise<boolean> {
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

    if ((await runKind(c, token.runId)) === "planned") {
      if (patch) await applyGraphPatch(c, token.runId, patch, "executor");
      await promoteReady(c, token.runId, "executor");
      await recomputeRunStatus(c, token.runId, "executor");
      return true;
    }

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
    if (await escalateSceneFailure(c, token.runId, token.nodeId, message, error.cls)) {
      await promoteReady(c, token.runId, "executor");
      await recomputeRunStatus(c, token.runId, "executor");
      return true;
    }
    await unscheduleDescendants(c, token.runId, token.nodeId, "executor");
    await recomputeRunStatus(c, token.runId, "executor");
    return true;
  });
}

// ---- planned runs: graph patches ---------------------------------------------------

async function runKind(c: Db, runId: string): Promise<RunKind> {
  const { rows } = await c.query<{ kind: RunKind }>("SELECT kind FROM runs WHERE run_id = $1", [runId]);
  return rows[0]?.kind ?? "legacy";
}

/**
 * A scene step that failed for good does not fail the run: it hands the scene to the
 * supervisor. The steps after it stay pending; the supervisor's patch replaces them.
 * Returns false for steps that are not part of a scene (those fail the run).
 */
async function escalateSceneFailure(
  c: pg.PoolClient, runId: string, failedNode: string, message: string, cls: ErrorClass | string
): Promise<boolean> {
  if ((await runKind(c, runId)) !== "planned") return false;
  const { rows } = await c.query<{ scene_id: string | null; route: string }>(
    "SELECT scene_id, route FROM nodes WHERE run_id = $1 AND node_id = $2",
    [runId, failedNode]
  );
  const sceneId = rows[0]?.scene_id;
  if (!sceneId || rows[0]?.route === "supervise") return false;
  const count = await c.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM nodes WHERE run_id = $1 AND scene_id = $2 AND route = 'supervise'",
    [runId, sceneId]
  );
  const nodeId = `supervise.${sceneId}.${(count.rows[0]?.n ?? 0) + 1}`;
  await applyGraphPatch(c, runId, {
    addNodes: [{
      nodeId, route: "supervise", queue: "llm", maxAttempts: 5, sceneId,
      input: { sceneId, trigger: "node_failed", failedNode, errorClass: cls, error: message.slice(0, 4000) },
    }],
  }, "executor");
  await promoteReady(c, runId, "executor");
  return true;
}

/**
 * Applies a patch inside an open transaction. Superseded / skipped / cancelled steps
 * lose their edges; new steps are inserted pending (promoteReady makes them ready).
 */
export async function applyGraphPatch(c: pg.PoolClient, runId: string, patch: GraphPatch, actor: Actor): Promise<void> {
  const stage = await c.query<{ stage: RunStage | null }>("SELECT stage FROM runs WHERE run_id = $1", [runId]);
  if (stage.rows[0]?.stage && ["CANCELLED", "DISCARDED"].includes(stage.rows[0].stage)) {
    await appendEvent(c, runId, "patch_ignored", actor, null, { reason: `run is ${stage.rows[0].stage}` });
    return;
  }
  if (patch.supersede?.length) {
    const { rows } = await c.query<{ node_id: string }>(
      `UPDATE nodes SET status = 'superseded', finished_at = now(), lease_owner = NULL, lease_until = NULL
       WHERE run_id = $1 AND node_id = ANY($2::text[]) AND status IN ('idle', 'pending', 'ready', 'failed')
       RETURNING node_id`,
      [runId, patch.supersede]
    );
    const gone = rows.map((r) => r.node_id);
    if (gone.length) {
      await c.query("DELETE FROM edges WHERE run_id = $1 AND (from_node = ANY($2::text[]) OR to_node = ANY($2::text[]))", [
        runId, gone,
      ]);
      for (const id of gone) await appendEvent(c, runId, "node_superseded", actor, id);
    }
  }
  if (patch.skip?.length) {
    const { rows } = await c.query<{ node_id: string }>(
      `UPDATE nodes SET status = 'skipped', finished_at = now()
       WHERE run_id = $1 AND node_id = ANY($2::text[]) AND optional AND status IN ('idle', 'pending', 'ready')
       RETURNING node_id`,
      [runId, patch.skip]
    );
    for (const r of rows) await appendEvent(c, runId, "node_skipped", actor, r.node_id);
  }
  for (const [from, to] of patch.removeEdges ?? []) {
    await c.query("DELETE FROM edges WHERE run_id = $1 AND from_node = $2 AND to_node = $3", [runId, from, to]);
  }
  if (patch.addNodes?.length) {
    const rows = patch.addNodes.map((n) => ({
      node_id: n.nodeId, route: n.route, queue: n.queue, max_attempts: n.maxAttempts ?? 3,
      scene_id: n.sceneId ?? null, input: n.input ?? {}, optional: n.optional ?? false,
    }));
    const inserted = await c.query<{ node_id: string }>(
      `INSERT INTO nodes (run_id, node_id, route, queue, max_attempts, scene_id, input, optional, status, generation)
       SELECT $1, x.node_id, x.route, x.queue, x.max_attempts, x.scene_id, x.input, x.optional, 'pending', 1
       FROM jsonb_to_recordset($2::jsonb) AS x(node_id text, route text, queue text, max_attempts int,
                                               scene_id text, input jsonb, optional boolean)
       ON CONFLICT (run_id, node_id) DO NOTHING
       RETURNING node_id`,
      [runId, JSON.stringify(rows)]
    );
    for (const r of inserted.rows) await appendEvent(c, runId, "node_created", actor, r.node_id);
  }
  if (patch.addEdges?.length) {
    await c.query(
      `INSERT INTO edges (run_id, from_node, to_node)
       SELECT $1, x.f, x.t FROM jsonb_to_recordset($2::jsonb) AS x(f text, t text)
       ON CONFLICT DO NOTHING`,
      [runId, JSON.stringify(patch.addEdges.map(([f, t]) => ({ f, t })))]
    );
  }
  if (patch.stage) {
    await c.query("UPDATE runs SET stage = $2 WHERE run_id = $1", [runId, patch.stage]);
    await appendEvent(c, runId, "stage_changed", actor, null, { stage: patch.stage });
  }
  for (const e of patch.events ?? []) await appendEvent(c, runId, e.kind, actor, e.nodeId ?? null, e.data ?? {});
  for (const n of patch.notify ?? []) await enqueueNotification(c, runId, n.kind, n.key, n.data ?? {});
}

/**
 * Planned runs: a pending step is ready when every step it depends on succeeded or
 * was skipped (dependencies are recounted, so patches can rewire them freely).
 */
async function promoteReady(c: pg.PoolClient, runId: string, actor: Actor): Promise<void> {
  await c.query(
    `UPDATE nodes n SET pending_deps = (
       SELECT count(*) FROM edges e JOIN nodes f ON f.run_id = e.run_id AND f.node_id = e.from_node
       WHERE e.run_id = n.run_id AND e.to_node = n.node_id AND f.status NOT IN ('succeeded', 'skipped')
     )::int
     WHERE n.run_id = $1 AND n.status = 'pending'`,
    [runId]
  );
  const ready = await c.query<{ node_id: string }>(
    `UPDATE nodes SET status = 'ready', available_at = now()
     WHERE run_id = $1 AND status = 'pending' AND pending_deps = 0 RETURNING node_id`,
    [runId]
  );
  for (const r of ready.rows) await appendEvent(c, runId, "node_ready", actor, r.node_id);
}

/** Creates a planned run with its first steps scheduled. */
export async function insertPlannedRun(
  runId: string, input: unknown, patch: GraphPatch, actor: Actor = "api",
  owner: { userId: string | null; check?: (c: pg.PoolClient) => Promise<void> } = { userId: null }
): Promise<void> {
  await withTx(async (c) => {
    // e.g. the free allowance, checked under the same transaction as the insert
    if (owner.check) await owner.check(c);
    await c.query(
      `INSERT INTO runs (run_id, input, kind, stage, status, activated_at, user_id)
       VALUES ($1, $2, 'planned', $3, 'active', now(), $4)`,
      [runId, JSON.stringify(input), patch.stage ?? "UNDERSTANDING", owner.userId]
    );
    await appendEvent(c, runId, "run_created", actor, null, { kind: "planned" });
    await applyGraphPatch(c, runId, patch, actor);
    await promoteReady(c, runId, actor);
    await recomputeRunStatus(c, runId, actor);
  });
}

/**
 * Applies a patch to a planned run from outside a step (approve, answers, refine...).
 * `check` runs inside the transaction with the run locked and may throw to refuse.
 */
export async function scheduleGraph(
  runId: string,
  build: (ctx: { c: pg.PoolClient; run: RunRow; nodes: NodeRow[] }) => Promise<GraphPatch | null>,
  actor: Actor = "api"
): Promise<GraphPatch | null> {
  return await withTx(async (c) => {
    const runs = await c.query<RunRow>("SELECT * FROM runs WHERE run_id = $1 FOR UPDATE", [runId]);
    const run = runs.rows[0];
    if (!run) throw new RunNotFoundError(runId);
    const nodes = await c.query<NodeRow>("SELECT * FROM nodes WHERE run_id = $1", [runId]);
    const patch = await build({ c, run, nodes: nodes.rows });
    if (!patch) return null;
    await applyGraphPatch(c, runId, patch, actor);
    await promoteReady(c, runId, actor);
    await c.query("UPDATE runs SET activated_at = now(), last_progress_at = now() WHERE run_id = $1", [runId]);
    await recomputeRunStatus(c, runId, actor);
    return patch;
  });
}

/** Stops a planned run: every step not yet running is cancelled; running ones finish but change nothing. */
export async function cancelPlannedRun(runId: string, stage: "CANCELLED" | "DISCARDED", actor: Actor = "user"): Promise<void> {
  await withTx(async (c) => {
    await lockRun(c, runId);
    await c.query(
      `UPDATE nodes SET status = 'cancelled', finished_at = now()
       WHERE run_id = $1 AND status IN ('idle', 'pending', 'ready')`,
      [runId]
    );
    await c.query("UPDATE runs SET stage = $2 WHERE run_id = $1", [runId, stage]);
    await appendEvent(c, runId, "stage_changed", actor, null, { stage });
    // A stopped build pays for the AI it already used (capped at its hold); the rest returns.
    await settleRunHolds(c, runId, "charge");
    await recomputeRunStatus(c, runId, actor);
  });
}

export async function setRunStage(runId: string, stage: RunStage, actor: Actor = "executor", data: Record<string, unknown> = {}): Promise<void> {
  await withTx(async (c) => {
    await c.query("UPDATE runs SET stage = $2 WHERE run_id = $1", [runId, stage]);
    await appendEvent(c, runId, "stage_changed", actor, null, { stage, ...data });
  });
}

export async function listGraphEvents(runId: string, afterSeq = 0, limit = 500): Promise<Array<{
  seq: string; at: Date; kind: string; node_id: string | null; actor: string; data: Record<string, unknown>;
}>> {
  const { rows } = await getPool().query(
    "SELECT seq, at, kind, node_id, actor, data FROM graph_events WHERE run_id = $1 AND seq > $2 ORDER BY seq LIMIT $3",
    [runId, afterSeq, limit]
  );
  return rows;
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
                    AND finished_at >= coalesce(r.activated_at, '-infinity'::timestamptz)
                    -- planned runs: a failed scene step was handed to the supervisor
                    AND NOT (r.kind = 'planned' AND scene_id IS NOT NULL AND route <> 'supervise')) THEN 'failed'
       ELSE 'idle' END
     WHERE run_id = $1 RETURNING status`,
    [runId]
  );
  const status = rows[0]?.status ?? "idle";
  if (before.rows[0]?.status === "active" && status !== "active") {
    await appendEvent(c, runId, "run_finished", actor, null, { status });
  }
  if (status === "failed") {
    const failed = await c.query(
      `UPDATE runs SET stage = 'FAILED'
       WHERE run_id = $1 AND kind = 'planned' AND (stage IS NULL OR stage <> ALL($2::text[]))`,
      [runId, TERMINAL_STAGES]
    );
    if (failed.rowCount) {
      await appendEvent(c, runId, "stage_changed", actor, null, { stage: "FAILED" });
      await settleRunHolds(c, runId, "refund"); // a failed video costs the user nothing
      await notifyFailure(c, runId);
    }
  }
  return status;
}

/** "Video failed" email for a planned run that just reached FAILED (once per failure). */
async function notifyFailure(c: Db, runId: string): Promise<void> {
  const { rows } = await c.query<{ n: number; error: string | null }>(
    `SELECT (SELECT count(*)::int FROM graph_events WHERE run_id = $1 AND kind = 'stage_changed' AND data->>'stage' = 'FAILED') AS n,
            (SELECT last_error FROM nodes WHERE run_id = $1 AND status = 'failed' ORDER BY finished_at DESC NULLS LAST LIMIT 1) AS error`,
    [runId]
  );
  await enqueueNotification(c, runId, "video_failed", `failed:${rows[0]?.n ?? 0}`, {
    error: (rows[0]?.error ?? "").slice(0, 500),
  });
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
          if (!(await escalateSceneFailure(c, n.run_id, n.node_id, "The worker running this step stopped responding.", "lease_expired"))) {
            await unscheduleDescendants(c, n.run_id, n.node_id, "watchdog");
          }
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
        if (!(await escalateSceneFailure(c, n.run_id, n.node_id, "The step ran longer than the maximum step time.", "hung"))) {
          await unscheduleDescendants(c, n.run_id, n.node_id, "watchdog");
        }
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
        await c.query(
          `UPDATE runs SET status = 'failed', last_progress_at = now(),
             stage = CASE WHEN kind = 'planned' THEN 'FAILED' ELSE stage END
           WHERE run_id = $1`,
          [r.run_id]
        );
        if ((await runKind(c, r.run_id)) === "planned") {
          await settleRunHolds(c, r.run_id, "refund");
          await notifyFailure(c, r.run_id);
        }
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
