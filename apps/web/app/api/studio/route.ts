import { NextResponse } from "next/server";
import { createPlannedRun, listPlannedRuns } from "../../../../../services/studio/runs";
import { errorResponse } from "../_lib/errors";
import { requireViewer } from "../_lib/viewer";
import { allowanceFor } from "../../../../../services/auth/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The signed-in account's planned runs (admins: all) and free allowance; create a run. */
export async function GET(req: Request) {
  try {
    const viewer = await requireViewer(req);
    return NextResponse.json({ runs: await listPlannedRuns(viewer), allowance: await allowanceFor(viewer) });
  } catch (error) {
    return errorResponse(error, "List planned runs");
  }
}

export async function POST(req: Request) {
  try {
    const viewer = await requireViewer(req);
    const body = await req.json().catch(() => null);
    const runId = await createPlannedRun(body, viewer);
    return NextResponse.json({ runId }, { status: 201 });
  } catch (error) {
    return errorResponse(error, "Create planned run");
  }
}
