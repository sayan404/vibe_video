import path from "path";
import { NextResponse } from "next/server";
import { verifyToken } from "../../../../../../services/delivery/signing";
import { RUNS_ROOT } from "../../../../../../services/delivery/storage";
import { serveFile } from "../../_lib/stream";
import { errorResponse } from "../../_lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Local media behind a short-lived signed token (R2 media uses presigned R2 URLs instead). */
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await params;
    const payload = verifyToken<{ p: string; d?: string }>(token);
    if (!payload || typeof payload.p !== "string") {
      return NextResponse.json({ error: "This link has expired. Reload the page for a new one." }, { status: 403 });
    }
    const file = path.resolve(RUNS_ROOT, payload.p);
    if (!file.startsWith(path.resolve(RUNS_ROOT) + path.sep) || !file.endsWith(".mp4")) {
      return NextResponse.json({ error: "Not allowed" }, { status: 403 });
    }
    const ttl = Math.max(0, payload.exp - Math.floor(Date.now() / 1000));
    return await serveFile(req, file, { contentType: "video/mp4", downloadName: payload.d, cacheSeconds: Math.min(ttl, 600) });
  } catch (error) {
    return errorResponse(error, "Serve media");
  }
}
