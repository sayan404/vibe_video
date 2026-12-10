import { withTx } from "./pool.js";

/**
 * Schema migrations, applied in order and recorded in schema_migrations. Kept in
 * TypeScript (not .sql files) so they ship inside any bundle. Never edit an applied
 * migration: add a new one.
 */

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "graph engine",
    sql: `
      CREATE TABLE runs (
        run_id           uuid PRIMARY KEY,
        created_at       timestamptz NOT NULL DEFAULT now(),
        input            jsonb NOT NULL,
        artifacts        jsonb NOT NULL DEFAULT '{}'::jsonb,
        status           text NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'active', 'failed')),
        priority         int NOT NULL DEFAULT 0,
        activated_at     timestamptz,
        last_progress_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX runs_created_idx ON runs (created_at DESC);
      CREATE INDEX runs_active_idx ON runs (last_progress_at) WHERE status = 'active';

      -- One row per step of a run. The table is also the work queue: workers claim
      -- 'ready' rows with FOR UPDATE SKIP LOCKED and hold them with a renewable lease.
      CREATE TABLE nodes (
        run_id           uuid NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        node_id          text NOT NULL,
        route            text NOT NULL,
        queue            text NOT NULL,
        status           text NOT NULL DEFAULT 'idle'
                         CHECK (status IN ('idle', 'pending', 'ready', 'running', 'succeeded', 'failed')),
        generation       int NOT NULL DEFAULT 0,
        attempts         int NOT NULL DEFAULT 0,
        max_attempts     int NOT NULL DEFAULT 5,
        pending_deps     int NOT NULL DEFAULT 0,
        input            jsonb NOT NULL DEFAULT '{}'::jsonb,
        available_at     timestamptz NOT NULL DEFAULT now(),
        lease_owner      text,
        lease_until      timestamptz,
        started_at       timestamptz,
        finished_at      timestamptz,
        last_error       text,
        last_error_class text,
        PRIMARY KEY (run_id, node_id)
      );
      CREATE INDEX nodes_ready_idx ON nodes (queue, available_at) WHERE status = 'ready';
      CREATE INDEX nodes_running_idx ON nodes (lease_until) WHERE status = 'running';

      CREATE TABLE edges (
        run_id    uuid NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        from_node text NOT NULL,
        to_node   text NOT NULL,
        PRIMARY KEY (run_id, from_node, to_node)
      );
      CREATE INDEX edges_to_idx ON edges (run_id, to_node);

      -- Append-only history of everything that happened to a run.
      CREATE TABLE graph_events (
        seq     bigserial PRIMARY KEY,
        run_id  uuid NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        at      timestamptz NOT NULL DEFAULT now(),
        kind    text NOT NULL,
        node_id text,
        actor   text NOT NULL,
        data    jsonb NOT NULL DEFAULT '{}'::jsonb
      );
      CREATE INDEX graph_events_run_idx ON graph_events (run_id, seq);
    `,
  },
];

const MIGRATION_LOCK = 727_274_001;

export async function migrate(): Promise<void> {
  await withTx(async (c) => {
    // Several processes may start at once; only one migrates.
    await c.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
    await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version    int PRIMARY KEY,
      name       text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await c.query<{ version: number }>("SELECT version FROM schema_migrations");
    const applied = new Set(rows.map((r) => r.version));
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue;
      await c.query(m.sql);
      await c.query("INSERT INTO schema_migrations (version, name) VALUES ($1, $2)", [m.version, m.name]);
      console.log(`[DB] applied migration ${m.version} (${m.name})`);
    }
  });
}
