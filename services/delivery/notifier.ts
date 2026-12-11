import { getPool } from "../db/pool.js";
import { providerFor, videoEmail, type VideoMailInfo } from "./email.js";

/**
 * Sends what the outbox holds. Rows are claimed with FOR UPDATE SKIP LOCKED and a
 * lease, so several workers never send the same email; a crashed sender's rows are
 * taken over when the lease expires. Failures retry with backoff for 24 h. Consumer
 * Gmail allows about 500 recipients a day: past VV_EMAIL_DAILY_CAP (default 450) sends
 * wait an hour.
 */

interface OutboxRow {
  id: string;
  run_id: string;
  kind: VideoMailInfo["kind"];
  payload: Record<string, unknown>;
  attempts: number;
  created_at: Date;
}

const LEASE_SECONDS = 120;
const GIVE_UP_MS = 24 * 60 * 60 * 1000;

let usersTable: boolean | null = null;

/** The run owner's address from the users table (login, milestone 8); null until then. */
export async function recipientFor(runId: string): Promise<string | null> {
  const db = getPool();
  if (!usersTable) {
    const { rows } = await db.query<{ ok: boolean }>("SELECT to_regclass('public.users') IS NOT NULL AS ok");
    usersTable = rows[0]?.ok ?? false;
    if (!usersTable) return null;
  }
  const { rows } = await db.query<{ email: string | null }>(
    "SELECT u.email FROM runs r JOIN users u ON u.id::text = r.user_id WHERE r.run_id = $1",
    [runId]
  );
  return rows[0]?.email ?? null;
}

async function claim(limit: number): Promise<OutboxRow[]> {
  const { rows } = await getPool().query<OutboxRow>(
    `UPDATE notification_outbox SET status = 'sending', attempts = attempts + 1,
       lease_until = now() + make_interval(secs => ${LEASE_SECONDS})
     WHERE id IN (
       SELECT id FROM notification_outbox
       WHERE (status = 'pending' AND available_at <= now()) OR (status = 'sending' AND lease_until < now())
       ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED
     )
     RETURNING id, run_id, kind, payload, attempts, created_at`,
    [limit]
  );
  return rows;
}

async function sentToday(): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    "SELECT count(*)::int AS n FROM notification_outbox WHERE status = 'sent' AND sent_at > now() - interval '1 day'"
  );
  return rows[0]?.n ?? 0;
}

async function titleOf(runId: string): Promise<string> {
  const { rows } = await getPool().query<{ title: string | null }>(
    `SELECT coalesce(
       (SELECT plan->>'title' FROM plans WHERE run_id = $1 ORDER BY version DESC LIMIT 1),
       brief->>'title', input->>'request', input->>'topic') AS title
     FROM runs WHERE run_id = $1`,
    [runId]
  );
  return (rows[0]?.title ?? "your video").slice(0, 120);
}

/** One pass over the outbox; returns how many emails were handled. */
export async function drainOutbox(limit = 10): Promise<number> {
  const rows = await claim(limit);
  const cap = Number(process.env.VV_EMAIL_DAILY_CAP) || 450;
  for (const row of rows) {
    try {
      const to = await recipientFor(row.run_id);
      const provider = providerFor(to);
      if (provider.name === "smtp" && (await sentToday()) >= cap) {
        await getPool().query(
          "UPDATE notification_outbox SET status = 'pending', attempts = attempts - 1, available_at = now() + interval '1 hour' WHERE id = $1",
          [row.id]
        );
        continue;
      }
      const msg = videoEmail({
        kind: row.kind, runId: row.run_id, title: await titleOf(row.run_id),
        seconds: Number(row.payload.seconds) || undefined, error: row.payload.error as string | undefined,
        round: Number(row.payload.round) || 0,
      }, to);
      const where = await provider.send(msg, `${row.id}-${row.kind}`);
      await getPool().query(
        `UPDATE notification_outbox SET status = $2, sent_at = now(), recipient = $3, last_error = NULL, lease_until = NULL
         WHERE id = $1`,
        [row.id, provider.name === "smtp" ? "sent" : "written", to]
      );
      console.log(`[notifier] ${row.kind} for ${row.run_id.slice(0, 8)} -> ${provider.name === "smtp" ? "sent" : where}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const giveUp = Date.now() - row.created_at.getTime() > GIVE_UP_MS || row.attempts >= 12;
      await getPool().query(
        `UPDATE notification_outbox SET status = $2, last_error = $3, lease_until = NULL,
           available_at = now() + make_interval(secs => $4)
         WHERE id = $1`,
        [row.id, giveUp ? "failed" : "pending", message.slice(0, 1000), Math.min(3600, 30 * 2 ** row.attempts)]
      );
      console.warn(`[notifier] ${row.kind} for ${row.run_id.slice(0, 8)} failed (${giveUp ? "giving up" : "will retry"}): ${message}`);
    }
  }
  return rows.length;
}

/** Polls the outbox in this process until stopped. */
export function startNotifier(pollMs = Number(process.env.VV_NOTIFY_POLL_MS) || 15_000): { stop: () => void; kick: () => void } {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let running = false;
  let again = false;
  const tick = async () => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    clearTimeout(timer);
    try {
      do {
        again = false;
        while (!stopped && (await drainOutbox()) > 0) {
          // keep going while there is work
        }
      } while (again && !stopped);
    } catch (e) {
      console.warn("[notifier] database error:", e instanceof Error ? e.message : e);
    } finally {
      running = false;
      if (!stopped) timer = setTimeout(() => void tick(), pollMs);
    }
  };
  timer = setTimeout(() => void tick(), 1000);
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
    kick: () => {
      clearTimeout(timer);
      void tick();
    },
  };
}
