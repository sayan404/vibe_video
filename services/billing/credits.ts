import path from "node:path";

import type pg from "pg";

import { AccessError, lockUser } from "../auth/access.js";
import { getPool, withTx, type Db } from "../db/pool.js";
import { RUNS_ROOT } from "../delivery/storage.js";
import { creditMarkup, summarizeUsage, usdToInrRate } from "../llm/usage.js";

/**
 * Credits (1 credit = ₹1). How money maps to AI usage:
 *
 *   AI tokens --price table--> USD --x VV_USD_INR--> ₹ cost --x VV_CREDIT_MARKUP (5)--> credits
 *
 * A video is paid in three moves, all rows of the append-only credit_ledger:
 * - hold: when its plan is approved (or a change is asked for), the expected cost times
 *   VV_CREDIT_HOLD_FACTOR is taken from the balance. Not enough balance: no build.
 * - charge: when the video is delivered, the real cost of that round is charged, never more
 *   than was held, and the hold is released (so the user gets back what was not used).
 * - refund: when it fails, the whole hold is released. A cancelled build pays what it used.
 * Free videos (VV_FREE_VIDEOS) and admins hold and pay nothing.
 */

export type RunBilling = "free" | "credits" | "admin";

/** Not enough credits: answered as 402 with a link to the Credits page. */
export class CreditsError extends AccessError {
  constructor(message: string) {
    super(402, message);
    this.name = "CreditsError";
  }
}

function numberEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Credits for an AI cost in USD (rounded up; 1 credit = ₹1). */
export function creditsForUsd(usd: number, rate = usdToInrRate(), markup = creditMarkup()): number {
  if (!(usd > 0)) return 0;
  return Math.ceil(usd * rate * markup - 1e-9);
}

/** How much more than the estimate is held (estimates run low on scenes that need repairs). */
export function holdFactor(): number {
  return numberEnv("VV_CREDIT_HOLD_FACTOR", 1.5);
}

export interface Quote {
  /** What the run is expected to cost in total, in credits. */
  expected: number;
  /** What is held from the balance before the build starts. */
  hold: number;
}

/** Quote for a build: what was spent so far (planning) plus the plan's estimate. */
export function quoteFor(spentUsd: number, estimateUsd: number, factor = holdFactor()): Quote {
  const total = Math.max(0, spentUsd) + Math.max(0, estimateUsd);
  return { expected: creditsForUsd(total), hold: Math.max(1, creditsForUsd(total * factor)) };
}

/** The charge for a round: its real cost (now minus what it started from), capped at the hold. */
export function chargeFor(realCredits: number, baselineCredits: number, held: number): number {
  return Math.min(Math.max(0, realCredits - baselineCredits), Math.max(0, held));
}

export function runUsageDir(runId: string): string {
  return path.join(RUNS_ROOT, runId);
}

export async function runSpentUsd(runId: string): Promise<number> {
  return (await summarizeUsage(runUsageDir(runId))).usd;
}

// ---- balance and history ------------------------------------------------------------------

export async function balanceOf(userId: string, c?: Db): Promise<number> {
  const { rows } = await (c ?? getPool()).query<{ balance: number }>(
    "SELECT coalesce(sum(delta), 0)::int AS balance FROM credit_ledger WHERE user_id = $1",
    [userId]
  );
  return rows[0]?.balance ?? 0;
}

export interface LedgerEntry {
  at: string;
  delta: number;
  kind: string;
  runId: string | null;
  title: string | null;
  note: string | null;
}

export async function ledgerOf(userId: string, limit = 50): Promise<LedgerEntry[]> {
  const { rows } = await getPool().query<{
    created_at: Date; delta: number; kind: string; run_id: string | null; title: string | null; note: string | null;
  }>(
    `SELECT l.created_at, l.delta, l.kind, l.run_id, r.brief->>'title' AS title, l.data->>'note' AS note
     FROM credit_ledger l LEFT JOIN runs r ON r.run_id = l.run_id
     WHERE l.user_id = $1 ORDER BY l.entry_id DESC LIMIT $2`,
    [userId, limit]
  );
  return rows.map((r) => ({
    at: r.created_at.toISOString(), delta: r.delta, kind: r.kind, runId: r.run_id, title: r.title, note: r.note,
  }));
}

/** Admin adjustment (e.g. a goodwill top-up); `ref` makes it idempotent. */
export async function adminAdjust(userId: string, delta: number, ref: string, note: string): Promise<void> {
  await withTx(async (c) => {
    await lockUser(c, userId);
    await c.query(
      `INSERT INTO credit_ledger (user_id, delta, kind, ref, data) VALUES ($1, $2, 'admin', $3, $4::jsonb)
       ON CONFLICT (kind, ref) DO NOTHING`,
      [userId, delta, ref, JSON.stringify({ note })]
    );
  });
}

// ---- holds and settlement -------------------------------------------------------------

function holdRef(runId: string, round: number): string {
  return `run:${runId}:r${round}`;
}

/**
 * Holds credits for one round of a run (round 0 = the first build, then one per change).
 * Call inside the transaction that schedules the work, after lockUser.
 */
export async function holdForRound(
  c: pg.PoolClient, opts: { userId: string; runId: string; round: number; quote: Quote; baselineCredits: number; what: string }
): Promise<void> {
  const balance = await balanceOf(opts.userId, c);
  if (balance < opts.quote.hold) {
    throw new CreditsError(
      `${opts.what} needs ${opts.quote.hold} credits held (about ${opts.quote.expected} expected; unused credits come back). ` +
        `You have ${balance}. Buy credits on the Credits page.`
    );
  }
  await c.query(
    `INSERT INTO credit_ledger (user_id, delta, kind, ref, run_id, data) VALUES ($1, $2, 'hold', $3, $4, $5::jsonb)`,
    [opts.userId, -opts.quote.hold, holdRef(opts.runId, opts.round), opts.runId, JSON.stringify({
      round: opts.round, expected: opts.quote.expected, baselineCredits: opts.baselineCredits,
    })]
  );
}

export type SettleMode = "charge" | "refund";

/**
 * Settles every open hold of a run: releases it and, for "charge", takes the real cost of
 * its round (capped at the hold). Idempotent: a settled hold is skipped. Safe to call from
 * any transaction (delivery, failure, cancel, watchdog).
 */
export async function settleRunHolds(c: pg.PoolClient, runId: string, mode: SettleMode): Promise<number> {
  const { rows: open } = await c.query<{ user_id: string; delta: number; ref: string; data: { baselineCredits?: number; round?: number } }>(
    `SELECT h.user_id, h.delta, h.ref, h.data FROM credit_ledger h
     WHERE h.kind = 'hold' AND h.run_id = $1
       AND NOT EXISTS (SELECT 1 FROM credit_ledger r WHERE r.kind = 'release' AND r.ref = h.ref)
     ORDER BY h.entry_id`,
    [runId]
  );
  if (open.length === 0) return 0;
  const realUsd = mode === "charge" ? await runSpentUsd(runId) : 0;
  const realCredits = creditsForUsd(realUsd);
  let charged = 0;
  for (const h of open) {
    await lockUser(c, h.user_id);
    const held = -h.delta;
    const released = await c.query(
      `INSERT INTO credit_ledger (user_id, delta, kind, ref, run_id, data) VALUES ($1, $2, 'release', $3, $4, $5::jsonb)
       ON CONFLICT (kind, ref) DO NOTHING`,
      [h.user_id, held, h.ref, runId, JSON.stringify({ mode, round: h.data.round ?? null })]
    );
    if (!released.rowCount || mode !== "charge") continue; // settled by someone else, or refunded
    const amount = chargeFor(realCredits, h.data.baselineCredits ?? 0, held);
    if (amount > 0) {
      await c.query(
        `INSERT INTO credit_ledger (user_id, delta, kind, ref, run_id, data) VALUES ($1, $2, 'charge', $3, $4, $5::jsonb)
         ON CONFLICT (kind, ref) DO NOTHING`,
        [h.user_id, -amount, h.ref, runId, JSON.stringify({
          round: h.data.round ?? null, realUsd: Math.round(realUsd * 10000) / 10000, realCredits,
          baselineCredits: h.data.baselineCredits ?? 0, held,
        })]
      );
      charged += amount;
    }
  }
  return charged;
}

export interface RunCredits {
  billing: RunBilling | null;
  /** Credits held right now for work in progress. */
  held: number;
  /** Credits charged so far for this run. */
  charged: number;
}

export async function runCredits(runId: string, billing: RunBilling | null): Promise<RunCredits> {
  const { rows } = await getPool().query<{ held: number; charged: number }>(
    `SELECT
       coalesce(-sum(delta) FILTER (WHERE kind = 'hold' AND NOT EXISTS (
         SELECT 1 FROM credit_ledger r WHERE r.kind = 'release' AND r.ref = l.ref)), 0)::int AS held,
       coalesce(-sum(delta) FILTER (WHERE kind = 'charge'), 0)::int AS charged
     FROM credit_ledger l WHERE run_id = $1`,
    [runId]
  );
  return { billing, held: rows[0]?.held ?? 0, charged: rows[0]?.charged ?? 0 };
}
