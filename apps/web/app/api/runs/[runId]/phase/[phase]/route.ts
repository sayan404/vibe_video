import { NextResponse } from "next/server";
import { isExportPhaseId, runPhase } from "../../../../../../../../services/pipeline/export";
import { errorResponse } from "../../../../_lib/errors";
import { requireAdmin } from "../../../../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ runId: string; phase: string }> }
) {
  try {
    await requireAdmin(req);
    const { runId, phase } = await params;
    if (!isExportPhaseId(phase)) {
      return NextResponse.json({ error: `Unknown phase: ${phase}` }, { status: 400 });
    }
    const run = await runPhase(runId, phase);
    return NextResponse.json({ run });
  } catch (error) {
    return errorResponse(error, "Run phase");
  }
}
