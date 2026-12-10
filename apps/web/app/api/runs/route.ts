import { NextResponse } from "next/server";
import { createRun, listRunStates } from "../../../../../services/pipeline/export";
import { errorResponse } from "../_lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const runs = await listRunStates();
    return NextResponse.json({ runs });
  } catch (error) {
    return errorResponse(error, "List runs");
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    const run = await createRun(body);
    return NextResponse.json({ run }, { status: 201 });
  } catch (error) {
    return errorResponse(error, "Create run");
  }
}
