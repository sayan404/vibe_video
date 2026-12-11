import { NextResponse } from "next/server";
import { startRunAll } from "../../../../../../../services/pipeline/export";
import { errorResponse } from "../../../_lib/errors";
import { requireAdmin } from "../../../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ runId: string }> }
) {
  try {
    await requireAdmin(req);
    const { runId } = await params;
    // Validates the run and takes its lock, then continues in the background.
    await startRunAll(runId);
    return NextResponse.json(
      { ok: true, message: "Generation started in background", runId },
      { status: 202 }
    );
  } catch (error) {
    return errorResponse(error, "Start pipeline");
  }
}
