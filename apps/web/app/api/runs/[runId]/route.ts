import { NextResponse } from "next/server";
import { getRunState, getRunUsage } from "../../../../../../services/pipeline/export";
import { errorResponse } from "../../_lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ runId: string }> }
) {
  try {
    const { runId } = await params;
    const [run, usage] = await Promise.all([getRunState(runId), getRunUsage(runId)]);
    return NextResponse.json({ run, usage });
  } catch (error) {
    return errorResponse(error, "Get run");
  }
}
