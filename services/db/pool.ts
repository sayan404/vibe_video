import pg from "pg";

/**
 * Postgres access. One pool per process (kept on globalThis so Next.js dev reloads
 * reuse it). Idle connections close after 30 s, so a serverless database (Neon) can
 * suspend when nothing is happening.
 */

export type Db = pg.Pool | pg.PoolClient;

export class DatabaseNotConfiguredError extends Error {
  constructor() {
    super("DATABASE_URL is not set. Point it at a Postgres database (see .env.example).");
    this.name = "DatabaseNotConfiguredError";
  }
}

export function getPool(): pg.Pool {
  const g = globalThis as { __vvPool?: pg.Pool };
  if (!g.__vvPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new DatabaseNotConfiguredError();
    const pool = new pg.Pool({
      connectionString,
      max: Number(process.env.VV_DB_POOL_MAX) || 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 20_000, // a suspended serverless database takes a moment to wake
    });
    pool.on("error", (err) => console.error("[DB] idle connection error:", err.message));
    g.__vvPool = pool;
  }
  return g.__vvPool;
}

export async function closePool(): Promise<void> {
  const g = globalThis as { __vvPool?: pg.Pool };
  const pool = g.__vvPool;
  g.__vvPool = undefined;
  await pool?.end();
}

/** Runs fn in one transaction; rolls back if it throws. */
export async function withTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
