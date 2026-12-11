import pg from "pg";

import { RUN_EVENTS_CHANNEL } from "../orchestrator/store.js";

/**
 * Live progress: one LISTEN connection per process, fanned out to subscribers by run.
 * Every history event of a run (step started, finished, scene rendered, stage changed)
 * is announced with NOTIFY "<runId>:<seq>" when its transaction commits.
 *
 * LISTEN needs a direct connection (a pooled one in transaction mode drops it): set
 * DATABASE_URL_DIRECT, or for Neon the "-pooler" part of the host is removed.
 */

type Listener = (seq: number) => void;

export function directDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.DATABASE_URL_DIRECT) return env.DATABASE_URL_DIRECT;
  if (!env.DATABASE_URL) return null;
  return env.DATABASE_URL.replace(/(@[^/.]+)-pooler(\.)/, "$1$2");
}

interface Hub {
  client: pg.Client | null;
  connecting: Promise<void> | null;
  listeners: Map<string, Set<Listener>>;
  /** Called after a reconnect: events may have been missed, so subscribers resync. */
  resync: Set<() => void>;
  retryMs: number;
}

function hub(): Hub {
  const g = globalThis as { __vvLiveHub?: Hub };
  return (g.__vvLiveHub ??= { client: null, connecting: null, listeners: new Map(), resync: new Set(), retryMs: 1000 });
}

async function connect(h: Hub): Promise<void> {
  const url = directDatabaseUrl();
  if (!url) throw new Error("DATABASE_URL is not set.");
  const client = new pg.Client({ connectionString: url, keepAlive: true });
  client.on("notification", (n) => {
    if (n.channel !== RUN_EVENTS_CHANNEL || !n.payload) return;
    const [runId, seq] = n.payload.split(":");
    for (const l of h.listeners.get(runId!) ?? []) l(Number(seq));
  });
  const lost = (err?: Error) => {
    if (h.client !== client) return;
    h.client = null;
    console.warn("[live] LISTEN connection lost:", err?.message ?? "closed");
    client.end().catch(() => undefined);
    if (h.listeners.size > 0) scheduleReconnect(h);
  };
  client.on("error", lost);
  client.on("end", () => lost());
  await client.connect();
  await client.query(`LISTEN ${RUN_EVENTS_CHANNEL}`);
  h.client = client;
  h.retryMs = 1000;
}

function scheduleReconnect(h: Hub): void {
  const wait = h.retryMs;
  h.retryMs = Math.min(30_000, h.retryMs * 2);
  setTimeout(() => {
    void ensureConnected(h).then(() => {
      for (const r of h.resync) r();
    }).catch(() => scheduleReconnect(h));
  }, wait).unref();
}

function ensureConnected(h: Hub): Promise<void> {
  if (h.client) return Promise.resolve();
  h.connecting ??= connect(h).finally(() => {
    h.connecting = null;
  });
  return h.connecting;
}

/**
 * Calls `onEvent` for every new history event of the run, and `onResync` after a lost
 * connection came back. Resolves once listening; rejects if LISTEN is not possible
 * (the caller then falls back to polling).
 */
export async function subscribeRunEvents(runId: string, onEvent: Listener, onResync: () => void): Promise<() => void> {
  const h = hub();
  let set = h.listeners.get(runId);
  if (!set) h.listeners.set(runId, (set = new Set()));
  set.add(onEvent);
  h.resync.add(onResync);
  const unsubscribe = () => {
    const s = h.listeners.get(runId);
    s?.delete(onEvent);
    if (s && s.size === 0) h.listeners.delete(runId);
    h.resync.delete(onResync);
  };
  try {
    await ensureConnected(h);
  } catch (e) {
    unsubscribe();
    throw e;
  }
  return unsubscribe;
}
