import { NextResponse } from "next/server";
import { createPlannedRun, listPlannedRuns } from "../../../../../services/studio/runs";
import { errorResponse } from "../_lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Planned runs (milestone 5): list and create. */
export async function GET() {
  try {
    return NextResponse.json({ runs: await listPlannedRuns() });
  } catch (error) {
    return errorResponse(error, "List planned runs");
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    const runId = await createPlannedRun(body);
    return NextResponse.json({ runId }, { status: 201 });
  } catch (error) {
    return errorResponse(error, "Create planned run");
  }
}
