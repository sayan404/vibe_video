import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionCookie } from "better-auth/cookies";
import {
  AccessError, assertAdmin, assertRunAccess, viewerFrom, type Viewer,
} from "../../../../../services/auth/access";
import { readyAuth } from "../../lib/auth";

/** The signed-in account, or null. No session cookie: null without asking the database. */
export async function getViewer(h?: Headers): Promise<Viewer | null> {
  const hdrs = h ?? (await headers());
  if (!getSessionCookie(hdrs)) return null;
  const session = await (await readyAuth()).api.getSession({ headers: hdrs });
  return session ? viewerFrom(session.user) : null;
}

export async function requireViewer(req: Request): Promise<Viewer> {
  const viewer = await getViewer(req.headers);
  if (!viewer) throw new AccessError(401, "Sign in to continue.");
  return viewer;
}

/** The viewer, if they own the run (or are an admin); 404 otherwise. */
export async function requireRunAccess(req: Request, runId: string): Promise<Viewer> {
  const viewer = await requireViewer(req);
  await assertRunAccess(viewer, runId);
  return viewer;
}

export async function requireAdmin(req: Request): Promise<Viewer> {
  const viewer = await requireViewer(req);
  assertAdmin(viewer);
  return viewer;
}

// ---- pages ----------------------------------------------------------------------------

/** For server pages: the viewer, or a redirect to the login page (back to `next` after). */
export async function pageViewer(next: string): Promise<Viewer> {
  const viewer = await getViewer();
  if (!viewer) redirect(`/login?next=${encodeURIComponent(next)}`);
  return viewer;
}

export async function pageAdmin(next: string): Promise<Viewer> {
  const viewer = await pageViewer(next);
  if (!viewer.isAdmin) redirect("/studio");
  return viewer;
}
