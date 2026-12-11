import { NextResponse } from "next/server";
import { getRunState, getRunUsage } from "../../../../../../services/pipeline/export";
import { errorResponse } from "../../_lib/errors";
import { requireAdmin } from "../../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ runId: string }> }
) {
  try {
    await requireAdmin(req);
    const { runId } = await params;
    const [run, usage] = await Promise.all([getRunState(runId), getRunUsage(runId)]);
    return NextResponse.json({ run, usage });
  } catch (error) {
    return errorResponse(error, "Get run");
  }
}
