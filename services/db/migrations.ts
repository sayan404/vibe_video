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
  {
    version: 2,
    name: "planned runs: plans, scenes, questions, fix memory",
    sql: `
      -- Planned runs grow their graph at run time: steps can be superseded by a newer
      -- version, skipped (optional steps) or cancelled with the run.
      ALTER TABLE nodes DROP CONSTRAINT nodes_status_check;
      ALTER TABLE nodes ADD CONSTRAINT nodes_status_check CHECK (status IN
        ('idle', 'pending', 'ready', 'running', 'succeeded', 'failed', 'superseded', 'skipped', 'cancelled'));
      ALTER TABLE nodes
        ADD COLUMN scene_id   text,
        ADD COLUMN optional   boolean NOT NULL DEFAULT false,
        ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();

      ALTER TABLE runs
        ADD COLUMN kind             text NOT NULL DEFAULT 'legacy' CHECK (kind IN ('legacy', 'planned')),
        ADD COLUMN stage            text,
        ADD COLUMN brief            jsonb,
        ADD COLUMN plan_version     int,
        ADD COLUMN supervisor_calls int NOT NULL DEFAULT 0;

      -- Every plan the planner (or the user's edits) produced; one is approved.
      CREATE TABLE plans (
        run_id       uuid NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        version      int NOT NULL,
        plan         jsonb NOT NULL,
        estimate_usd numeric NOT NULL DEFAULT 0,
        source       text NOT NULL CHECK (source IN ('planner', 'user', 'refine')),
        feedback     text,
        status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'superseded', 'discarded')),
        created_at   timestamptz NOT NULL DEFAULT now(),
        approved_at  timestamptz,
        PRIMARY KEY (run_id, version)
      );

      -- One row per version of a scene. The live version of a scene is its highest
      -- version that is not superseded / removed.
      CREATE TABLE scenes (
        run_id        uuid NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        scene_id      text NOT NULL,
        version       int NOT NULL,
        position      double precision NOT NULL,
        route         text NOT NULL,
        spec          jsonb NOT NULL,
        status        text NOT NULL DEFAULT 'planned'
                      CHECK (status IN ('planned', 'building', 'ready', 'degraded', 'failed', 'superseded', 'removed')),
        seconds       double precision,
        audio_path    text,
        audio_seconds double precision,
        code_path     text,
        clean_code_path text,
        clip_path     text,
        clip_seconds  double precision,
        timeline      jsonb,
        thumb_path    text,
        frames        jsonb,
        qa            jsonb,
        history       jsonb NOT NULL DEFAULT '[]'::jsonb,
        pending_fix   jsonb,
        patches       int NOT NULL DEFAULT 0,
        note          text,
        updated_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (run_id, scene_id, version)
      );
      CREATE INDEX scenes_run_idx ON scenes (run_id, position);

      -- Clarifying questions from intake and the user's answers.
      CREATE TABLE questions (
        run_id      uuid NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        round       int NOT NULL,
        questions   jsonb NOT NULL,
        answers     jsonb,
        asked_at    timestamptz NOT NULL DEFAULT now(),
        answered_at timestamptz,
        PRIMARY KEY (run_id, round)
      );

      -- Repairs that worked, keyed by a normalized error signature.
      CREATE TABLE fix_memory (
        id            bigserial PRIMARY KEY,
        signature     text NOT NULL UNIQUE,
        error_class   text NOT NULL,
        change        text NOT NULL,
        success_count int NOT NULL DEFAULT 1,
        created_at    timestamptz NOT NULL DEFAULT now(),
        last_used_at  timestamptz NOT NULL DEFAULT now()
      );

      -- Fuzzy matching of signatures when the database allows pg_trgm (Neon and
      -- stock Postgres do); without it, lookups fall back to exact / prefix matches.
      DO $$
      BEGIN
        CREATE EXTENSION IF NOT EXISTS pg_trgm;
        CREATE INDEX fix_memory_sig_trgm ON fix_memory USING gin (signature gin_trgm_ops);
      EXCEPTION WHEN OTHERS THEN
        RAISE NOTICE 'pg_trgm not available: fix memory uses exact matching';
      END $$;
    `,
  },
  {
    version: 3,
    name: "async UX: notification outbox, share links, run owner",
    sql: `
      -- Owner of a run (set by login, milestone 8). Emails go to the owner's address.
      ALTER TABLE runs ADD COLUMN user_id text;

      -- Transactional outbox: a row is written in the same transaction as the state
      -- change it reports, then sent (or written to a file) by the notifier.
      CREATE TABLE notification_outbox (
        id           bigserial PRIMARY KEY,
        run_id       uuid NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        kind         text NOT NULL CHECK (kind IN ('video_ready', 'video_failed')),
        dedupe_key   text NOT NULL UNIQUE,
        payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
        status       text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'sending', 'sent', 'written', 'failed')),
        attempts     int NOT NULL DEFAULT 0,
        available_at timestamptz NOT NULL DEFAULT now(),
        lease_until  timestamptz,
        recipient    text,
        last_error   text,
        created_at   timestamptz NOT NULL DEFAULT now(),
        sent_at      timestamptz
      );
      CREATE INDEX outbox_pending_idx ON notification_outbox (available_at) WHERE status IN ('pending', 'sending');

      -- Revocable public links to a delivered video.
      CREATE TABLE share_links (
        token          text PRIMARY KEY,
        run_id         uuid NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        round          int NOT NULL,
        created_at     timestamptz NOT NULL DEFAULT now(),
        revoked_at     timestamptz,
        views          int NOT NULL DEFAULT 0,
        last_viewed_at timestamptz
      );
      CREATE INDEX share_links_run_idx ON share_links (run_id);
    `,
  },
  {
    version: 4,
    name: "voice: sentence timing and recorded narration",
    sql: `
      -- When each narration sentence is spoken (seconds from the scene start): exact
      -- caption timing and animation beats.
      ALTER TABLE scenes ADD COLUMN narration_beats jsonb;
      -- Who voiced the scene: 'tts' (text to speech) or 'user' (recorded by the user).
      ALTER TABLE scenes ADD COLUMN voice_source text;
    `,
  },
  {
    version: 5,
    name: "login: users, sessions, accounts, verifications (Better Auth)",
    // Generated by Better Auth's getMigrations for the mapping in services/auth/options.ts
    // (checked by services/auth/auth.test.ts against the installed version).
    sql: `
      CREATE TABLE users (
        id             text NOT NULL PRIMARY KEY,
        name           text NOT NULL,
        email          text NOT NULL UNIQUE,
        email_verified boolean NOT NULL,
        image          text,
        created_at     timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at     timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE sessions (
        id         text NOT NULL PRIMARY KEY,
        expires_at timestamptz NOT NULL,
        token      text NOT NULL UNIQUE,
        created_at timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at timestamptz NOT NULL,
        ip_address text,
        user_agent text,
        user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE
      );
      CREATE TABLE accounts (
        id                       text NOT NULL PRIMARY KEY,
        account_id               text NOT NULL,
        provider_id              text NOT NULL,
        user_id                  text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        access_token             text,
        refresh_token            text,
        id_token                 text,
        access_token_expires_at  timestamptz,
        refresh_token_expires_at timestamptz,
        scope                    text,
        password                 text,
        created_at               timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at               timestamptz NOT NULL
      );
      CREATE TABLE verifications (
        id         text NOT NULL PRIMARY KEY,
        identifier text NOT NULL,
        value      text NOT NULL,
        expires_at timestamptz NOT NULL,
        created_at timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE INDEX sessions_user_id_idx ON sessions (user_id);
      CREATE INDEX accounts_user_id_idx ON accounts (user_id);
      CREATE INDEX verifications_identifier_idx ON verifications (identifier);

      -- Each user's runs (Studio list, free-video allowance).
      CREATE INDEX runs_user_idx ON runs (user_id, created_at DESC);
    `,
  },
  {
    version: 6,
    name: "credits: packs, manual UPI payments, append-only ledger",
    sql: `
      -- How a run's build is paid for, fixed when its plan is approved.
      ALTER TABLE runs ADD COLUMN billing text CHECK (billing IN ('free', 'credits', 'admin'));
      UPDATE runs r SET billing = 'free'
       WHERE kind = 'planned' AND user_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM nodes n WHERE n.run_id = r.run_id AND n.route = 'deliver');

      -- Packs are data: change prices here (or later from an admin page) without a deploy.
      CREATE TABLE credit_packs (
        pack_id     text PRIMARY KEY,
        name        text NOT NULL,
        price_paise int NOT NULL CHECK (price_paise > 0),
        credits     int NOT NULL CHECK (credits > 0),
        active      boolean NOT NULL DEFAULT true,
        sort        int NOT NULL DEFAULT 0,
        created_at  timestamptz NOT NULL DEFAULT now()
      );
      INSERT INTO credit_packs (pack_id, name, price_paise, credits, sort) VALUES
        ('starter', 'Starter', 19900, 200, 1),
        ('creator', 'Creator', 49900, 525, 2),
        ('pro', 'Pro', 99900, 1100, 3);

      -- A UPI payment the user makes to the configured UPI ID and an admin checks by hand.
      -- The pack's price and credits are copied in, so later price changes never alter it.
      CREATE TABLE upi_payments (
        payment_id   uuid PRIMARY KEY,
        user_id      text NOT NULL REFERENCES users (id),
        pack_id      text NOT NULL REFERENCES credit_packs (pack_id),
        pack_name    text NOT NULL,
        credits      int NOT NULL CHECK (credits > 0),
        price_paise  int NOT NULL CHECK (price_paise > 0),
        -- price plus a few paise, unique among open orders, so the admin can match it
        amount_paise int NOT NULL CHECK (amount_paise >= price_paise),
        ref_code     text NOT NULL UNIQUE,
        utr          text,
        status       text NOT NULL DEFAULT 'awaiting_utr'
                     CHECK (status IN ('awaiting_utr', 'submitted', 'approved', 'rejected', 'expired')),
        created_at   timestamptz NOT NULL DEFAULT now(),
        submitted_at timestamptz,
        reviewed_at  timestamptz,
        reviewed_by  text,
        note         text
      );
      CREATE UNIQUE INDEX upi_payments_utr_uq ON upi_payments (utr) WHERE utr IS NOT NULL AND status <> 'rejected';
      CREATE UNIQUE INDEX upi_payments_open_amount_uq ON upi_payments (amount_paise) WHERE status IN ('awaiting_utr', 'submitted');
      CREATE INDEX upi_payments_user_idx ON upi_payments (user_id, created_at DESC);
      CREATE INDEX upi_payments_status_idx ON upi_payments (status, created_at);

      -- Every credit change is a row; a balance is the sum of delta. (kind, ref) is unique,
      -- so a retried purchase, hold or settlement is a no-op.
      CREATE TABLE credit_ledger (
        entry_id   bigserial PRIMARY KEY,
        user_id    text NOT NULL REFERENCES users (id),
        delta      int NOT NULL,
        kind       text NOT NULL CHECK (kind IN ('purchase', 'hold', 'release', 'charge', 'admin')),
        ref        text NOT NULL,
        run_id     uuid,
        payment_id uuid REFERENCES upi_payments (payment_id),
        data       jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (kind, ref)
      );
      CREATE INDEX credit_ledger_user_idx ON credit_ledger (user_id, entry_id DESC);
      CREATE INDEX credit_ledger_run_idx ON credit_ledger (run_id) WHERE run_id IS NOT NULL;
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

/** Applies migrations once per process (login needs its tables before any other call). */
export function ensureMigrated(): Promise<void> {
  const g = globalThis as { __vvMigrated?: Promise<void> };
  g.__vvMigrated ??= migrate().catch((e) => {
    g.__vvMigrated = undefined; // try again on the next call
    throw e;
  });
  return g.__vvMigrated;
}
