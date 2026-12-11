import { NextResponse } from "next/server";
import { RECORDING_LIMITS, RecordingError, useRecordedVoice } from "../../../../../../../../services/studio/runs";
import { errorResponse } from "../../../../_lib/errors";
import { requireRunAccess } from "../../../../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The user's own narration for one scene (multipart form, field "audio"). */
export async function POST(req: Request, { params }: { params: Promise<{ runId: string; sceneId: string }> }) {
  try {
    const { runId, sceneId } = await params;
    await requireRunAccess(req, runId);
    if (!/^s\d{1,3}$/.test(sceneId)) return NextResponse.json({ error: "Unknown scene" }, { status: 404 });
    const length = Number(req.headers.get("content-length") ?? 0);
    if (length > RECORDING_LIMITS.maxBytes + 64 * 1024) {
      return NextResponse.json({ error: "The recording is larger than 10 MB." }, { status: 413 });
    }
    const form = await req.formData();
    const file = form.get("audio");
    if (!(file instanceof Blob)) return NextResponse.json({ error: "No recording was sent." }, { status: 400 });
    await useRecordedVoice(runId, sceneId, { bytes: Buffer.from(await file.arrayBuffer()), type: file.type || "audio/webm" });
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof RecordingError) return NextResponse.json({ error: error.message }, { status: 400 });
    return errorResponse(error, "Use recording");
  }
}
