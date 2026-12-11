import { readFile } from "fs/promises";
import { NextResponse } from "next/server";
import { sceneThumbPath } from "../../../../../../../../services/studio/runs";
import { errorResponse } from "../../../../_lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ runId: string; sceneId: string }> }) {
  try {
    const { runId, sceneId } = await params;
    const p = await sceneThumbPath(runId, sceneId);
    if (!p) return NextResponse.json({ error: "No thumbnail yet" }, { status: 404 });
    return new NextResponse(new Uint8Array(await readFile(p)), {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" },
    });
  } catch (error) {
    return errorResponse(error, "Scene thumbnail");
  }
}
