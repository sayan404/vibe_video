import { randomInt, randomUUID } from "node:crypto";

import { lockUser } from "../auth/access.js";
import { getPool, withTx, type Db } from "../db/pool.js";

/**
 * Buying credits with UPI, checked by hand (no payment gateway):
 * 1. The user picks a pack. An order gets a reference code (VV-XXXXXX) and an amount of
 *    the pack's price plus 1-99 paise, unique among open orders, so the admin can match the
 *    payment in their bank app at a glance.
 * 2. The page shows a UPI QR / upi:// link to VV_UPI_ID with that amount and reference.
 * 3. After paying, the user enters the 12-digit UTR from their UPI app ("submitted").
 * 4. An admin checks the bank app and approves (credits are added to the ledger, once) or
 *    rejects. Orders without a UTR expire after a day.
 */

export class PaymentError extends Error {
  constructor(public readonly status: 400 | 404 | 409 | 503, message: string) {
    super(message);
    this.name = "PaymentError";
  }
}

export interface UpiConfig {
  vpa: string;
  payee: string;
}

export function upiConfig(env: NodeJS.ProcessEnv = process.env): UpiConfig | null {
  const vpa = (env.VV_UPI_ID ?? "").trim();
  if (!/^[\w.-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,64}$/.test(vpa)) return null;
  return { vpa, payee: (env.VV_UPI_NAME ?? "").trim() || "Vibe Video" };
}

export function rupees(paise: number): string {
  return (paise / 100).toFixed(2);
}

/** upi://pay link (NPCI deep link): opens any UPI app with payee, amount and note filled in. */
export function upiLink(cfg: UpiConfig, amountPaise: number, refCode: string): string {
  const q = new URLSearchParams({
    pa: cfg.vpa, pn: cfg.payee, am: rupees(amountPaise), cu: "INR", tn: `Vibe Video ${refCode}`,
  });
  return `upi://pay?${q.toString().replace(/\+/g, "%20")}`;
}

/** A UPI transaction reference (UTR / RRN) is 12 digits. */
export function normalizeUtr(raw: string): string | null {
  const utr = raw.replace(/[\s-]/g, "");
  return /^\d{12}$/.test(utr) ? utr : null;
}

const REF_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L

export function newRefCode(): string {
  let s = "";
  for (let i = 0; i < 6; i++) s += REF_ALPHABET[randomInt(REF_ALPHABET.length)];
  return `VV-${s}`;
}

/** Price plus 1-99 paise that no open order uses; null when all 99 are taken. */
export function pickAmountPaise(pricePaise: number, takenAmounts: Set<number>, rand = (n: number) => randomInt(n)): number | null {
  const free: number[] = [];
  for (let p = 1; p <= 99; p++) if (!takenAmounts.has(pricePaise + p)) free.push(pricePaise + p);
  return free.length ? free[rand(free.length)]! : null;
}

export const ORDER_TTL_HOURS = 24;
const MAX_OPEN_ORDERS = 3;

// ---- packs and orders ------------------------------------------------------------------

export interface Pack {
  packId: string;
  name: string;
  pricePaise: number;
  credits: number;
}

export async function listPacks(): Promise<Pack[]> {
  const { rows } = await getPool().query<{ pack_id: string; name: string; price_paise: number; credits: number }>(
    "SELECT pack_id, name, price_paise, credits FROM credit_packs WHERE active ORDER BY sort, price_paise"
  );
  return rows.map((r) => ({ packId: r.pack_id, name: r.name, pricePaise: r.price_paise, credits: r.credits }));
}

export type PaymentStatus = "awaiting_utr" | "submitted" | "approved" | "rejected" | "expired";

export interface Payment {
  paymentId: string;
  userId: string;
  email?: string;
  packName: string;
  credits: number;
  pricePaise: number;
  amountPaise: number;
  refCode: string;
  utr: string | null;
  status: PaymentStatus;
  createdAt: string;
  submittedAt: string | null;
  reviewedAt: string | null;
  note: string | null;
}

interface PaymentRow {
  payment_id: string; user_id: string; email?: string; pack_name: string; credits: number; price_paise: number;
  amount_paise: number; ref_code: string; utr: string | null; status: PaymentStatus; created_at: Date;
  submitted_at: Date | null; reviewed_at: Date | null; note: string | null;
}

function toPayment(r: PaymentRow): Payment {
  return {
    paymentId: r.payment_id, userId: r.user_id, email: r.email, packName: r.pack_name, credits: r.credits,
    pricePaise: r.price_paise, amountPaise: r.amount_paise, refCode: r.ref_code, utr: r.utr, status: r.status,
    createdAt: r.created_at.toISOString(), submittedAt: r.submitted_at?.toISOString() ?? null,
    reviewedAt: r.reviewed_at?.toISOString() ?? null, note: r.note,
  };
}

async function expireStale(c: Db): Promise<void> {
  await c.query(
    `UPDATE upi_payments SET status = 'expired'
     WHERE status = 'awaiting_utr' AND created_at < now() - make_interval(hours => $1)`,
    [ORDER_TTL_HOURS]
  );
}

const ORDER_LOCK = 727_274_003;

export async function createOrder(userId: string, packId: string): Promise<Payment> {
  if (!upiConfig()) throw new PaymentError(503, "Payments are not set up yet (VV_UPI_ID is missing).");
  return await withTx(async (c) => {
    // One order at a time across users: amounts must differ among open orders.
    await c.query("SELECT pg_advisory_xact_lock($1)", [ORDER_LOCK]);
    await lockUser(c, userId);
    await expireStale(c);
    const pack = await c.query<{ name: string; price_paise: number; credits: number }>(
      "SELECT name, price_paise, credits FROM credit_packs WHERE pack_id = $1 AND active", [packId]
    );
    if (!pack.rows[0]) throw new PaymentError(404, "That pack is not available.");
    const open = await c.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM upi_payments WHERE user_id = $1 AND status = 'awaiting_utr'", [userId]
    );
    if ((open.rows[0]?.n ?? 0) >= MAX_OPEN_ORDERS) {
      throw new PaymentError(409, "You already have unpaid orders. Pay one of them (or wait a day for them to expire).");
    }
    const { price_paise, credits, name } = pack.rows[0];
    const taken = await c.query<{ amount_paise: number }>(
      "SELECT amount_paise FROM upi_payments WHERE status IN ('awaiting_utr', 'submitted') AND amount_paise BETWEEN $1 AND $1 + 99",
      [price_paise]
    );
    const amount = pickAmountPaise(price_paise, new Set(taken.rows.map((r) => r.amount_paise)));
    if (amount === null) throw new PaymentError(409, "Too many open orders for this pack right now. Try again in a little while.");
    const { rows } = await c.query<PaymentRow>(
      `INSERT INTO upi_payments (payment_id, user_id, pack_id, pack_name, credits, price_paise, amount_paise, ref_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [randomUUID(), userId, packId, name, credits, price_paise, amount, newRefCode()]
    );
    return toPayment(rows[0]!);
  });
}

export async function listPayments(userId: string, limit = 20): Promise<Payment[]> {
  await expireStale(getPool());
  const { rows } = await getPool().query<PaymentRow>(
    "SELECT * FROM upi_payments WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2", [userId, limit]
  );
  return rows.map(toPayment);
}

function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string })?.code === "23505";
}

/** The user's UTR for their order (they can correct it until an admin reviews it). */
export async function submitUtr(userId: string, paymentId: string, rawUtr: string): Promise<Payment> {
  const utr = normalizeUtr(rawUtr);
  if (!utr) throw new PaymentError(400, "Enter the 12-digit UTR (UPI reference number) from your UPI app.");
  try {
    return await withTx(async (c) => {
      const cur = await c.query<PaymentRow>(
        "SELECT * FROM upi_payments WHERE payment_id = $1 AND user_id = $2 FOR UPDATE", [paymentId, userId]
      );
      const p = cur.rows[0];
      if (!p) throw new PaymentError(404, "Order not found.");
      if (p.status !== "awaiting_utr" && p.status !== "submitted") {
        throw new PaymentError(409, `This order is ${p.status.replace("_", " ")}; it can't take a UTR.`);
      }
      const { rows } = await c.query<PaymentRow>(
        `UPDATE upi_payments SET utr = $2, status = 'submitted', submitted_at = now()
         WHERE payment_id = $1 RETURNING *`,
        [paymentId, utr]
      );
      return toPayment(rows[0]!);
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new PaymentError(409, "That UTR was already used for another order.");
    throw e;
  }
}

// ---- admin -------------------------------------------------------------------------------

export async function adminListPayments(filter: "open" | "all" = "open", limit = 100): Promise<Payment[]> {
  await expireStale(getPool());
  const { rows } = await getPool().query<PaymentRow>(
    `SELECT p.*, u.email FROM upi_payments p JOIN users u ON u.id = p.user_id
     WHERE ($1::boolean OR p.status IN ('submitted', 'awaiting_utr'))
     ORDER BY (p.status = 'submitted') DESC, p.created_at DESC LIMIT $2`,
    [filter === "all", limit]
  );
  return rows.map(toPayment);
}

/** Approves (credits added once, by the ledger's unique ref) or rejects an order. */
export async function reviewPayment(
  paymentId: string, action: "approve" | "reject", adminEmail: string, note?: string
): Promise<Payment & { email: string }> {
  return await withTx(async (c) => {
    const cur = await c.query<PaymentRow & { email: string }>(
      `SELECT p.*, u.email FROM upi_payments p JOIN users u ON u.id = p.user_id
       WHERE p.payment_id = $1 FOR UPDATE OF p`,
      [paymentId]
    );
    const p = cur.rows[0];
    if (!p) throw new PaymentError(404, "Order not found.");
    if (p.status === (action === "approve" ? "approved" : "rejected")) return { ...toPayment(p), email: p.email };
    if (!["awaiting_utr", "submitted", "expired"].includes(p.status)) {
      throw new PaymentError(409, `This order is already ${p.status}.`);
    }
    if (action === "approve") {
      await lockUser(c, p.user_id);
      await c.query(
        `INSERT INTO credit_ledger (user_id, delta, kind, ref, payment_id, data)
         VALUES ($1, $2, 'purchase', $3, $4, $5::jsonb) ON CONFLICT (kind, ref) DO NOTHING`,
        [p.user_id, p.credits, `upi:${paymentId}`, paymentId, JSON.stringify({
          note: `${p.pack_name} pack, ₹${rupees(p.amount_paise)} via UPI (${p.ref_code})`, utr: p.utr,
        })]
      );
    }
    const { rows } = await c.query<PaymentRow>(
      `UPDATE upi_payments SET status = $2, reviewed_at = now(), reviewed_by = $3, note = $4
       WHERE payment_id = $1 RETURNING *`,
      [paymentId, action === "approve" ? "approved" : "rejected", adminEmail, note?.slice(0, 500) || null]
    );
    return { ...toPayment(rows[0]!), email: p.email };
  });
}
