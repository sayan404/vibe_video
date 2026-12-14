import { getPool, type Db } from "../db/pool.js";

/**
 * Who may see and do what (milestone 8, before payments):
 * - Every run belongs to the account that created it; nobody else can open it (they get
 *   "not found", so run ids reveal nothing).
 * - Admins (VV_ADMIN_EMAILS) see every run, including runs made before login existed,
 *   and are the only ones who can use the older phase pipeline.
 * - Anyone can sign up with Google. Each account gets a small free allowance:
 *   VV_FREE_VIDEOS videos (a video counts once its plan is approved, when the build starts
 *   spending) and VV_FREE_PLANS planned runs. After that videos are paid with credits
 *   (services/billing). Admins have no limit and pay nothing.
 */

export interface Viewer {
  userId: string;
  email: string;
  name: string;
  image: string | null;
  isAdmin: boolean;
}

/** Refused access: 401 (not signed in), 402 (not enough credits), 403 (not allowed), 404 (not yours or missing). */
export class AccessError extends Error {
  constructor(public readonly status: 401 | 402 | 403 | 404, message: string) {
    super(message);
    this.name = "AccessError";
  }
}

export function adminEmails(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set((env.VV_ADMIN_EMAILS ?? "").split(/[,\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean));
}

export function viewerFrom(user: { id: string; email: string; name?: string | null; image?: string | null }): Viewer {
  return {
    userId: user.id,
    email: user.email,
    name: user.name || user.email,
    image: user.image ?? null,
    isAdmin: adminEmails().has(user.email.toLowerCase()),
  };
}

/** The run's owner: a user id, null (made before login), or undefined (no such run). */
export async function runOwner(runId: string, c?: Db): Promise<string | null | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(runId)) return undefined;
  const { rows } = await (c ?? getPool()).query<{ user_id: string | null }>("SELECT user_id FROM runs WHERE run_id = $1", [runId]);
  return rows.length ? rows[0]!.user_id : undefined;
}

export function mayAccess(viewer: Viewer, owner: string | null | undefined): boolean {
  if (owner === undefined) return false;
  return viewer.isAdmin || (owner !== null && owner === viewer.userId);
}

/** Throws 404 unless the viewer owns the run (or is an admin). */
export async function assertRunAccess(viewer: Viewer, runId: string): Promise<void> {
  if (!mayAccess(viewer, await runOwner(runId))) throw new AccessError(404, "Not found");
}

export function assertAdmin(viewer: Viewer): void {
  if (!viewer.isAdmin) throw new AccessError(403, "This part of the app is for admins.");
}

// ---- free allowance ---------------------------------------------------------------------

export interface Allowance {
  unlimited: boolean;
  videosUsed: number;
  videosAllowed: number;
  plansUsed: number;
  plansAllowed: number;
  /** Credit balance (1 credit = ₹1). */
  credits: number;
}

function limit(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export async function allowanceFor(viewer: Pick<Viewer, "userId" | "isAdmin">, c?: Db): Promise<Allowance> {
  const { rows } = await (c ?? getPool()).query<{ plans: number; videos: number; balance: number }>(
    `SELECT count(*)::int AS plans,
            count(*) FILTER (WHERE r.billing = 'free')::int AS videos,
            (SELECT coalesce(sum(delta), 0)::int FROM credit_ledger WHERE user_id = $1) AS balance
     FROM runs r WHERE r.user_id = $1 AND r.kind = 'planned'`,
    [viewer.userId]
  );
  return {
    unlimited: viewer.isAdmin,
    videosUsed: rows[0]?.videos ?? 0,
    videosAllowed: limit("VV_FREE_VIDEOS", 2),
    plansUsed: rows[0]?.plans ?? 0,
    plansAllowed: limit("VV_FREE_PLANS", 6),
    credits: rows[0]?.balance ?? 0,
  };
}

/** Serializes allowance checks of one user (two tabs can't both take the last free video). */
export async function lockUser(c: Db, userId: string): Promise<void> {
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`vv-user:${userId}`]);
}

export async function assertCanPlan(owner: Pick<Viewer, "userId" | "isAdmin">, c?: Db): Promise<void> {
  if (owner.isAdmin) return;
  const a = await allowanceFor(owner, c);
  // Planning past the free plans is open to anyone with credits (the build is what they pay for).
  if (a.plansUsed >= a.plansAllowed && a.credits <= 0) {
    throw new AccessError(402, `You have used your ${a.plansAllowed} free video plans. Buy credits on the Credits page to plan more.`);
  }
}

/** Whether the owner still has a free video (a video counts once its plan is approved). */
export async function hasFreeVideo(owner: Pick<Viewer, "userId" | "isAdmin">, c?: Db): Promise<boolean> {
  const a = await allowanceFor(owner, c);
  return a.videosUsed < a.videosAllowed;
}
