import { NextResponse } from "next/server";
import { getPlannedRunView } from "../../../../../../services/studio/runs";
import { errorResponse } from "../../_lib/errors";
import { requireRunAccess } from "../../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ runId: string }> }) {
  try {
    const { runId } = await params;
    const viewer = await requireRunAccess(req, runId);
    return NextResponse.json({ run: await getPlannedRunView(runId), viewer: { isAdmin: viewer.isAdmin } });
  } catch (error) {
    return errorResponse(error, "Get planned run");
  }
}
