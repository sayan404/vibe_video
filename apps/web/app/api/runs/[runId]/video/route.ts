import { createReadStream } from "fs";
import { stat } from "fs/promises";
import { NextResponse } from "next/server";
import { Readable } from "stream";
import { loadRunState } from "../../../../../../../services/pipeline/export";
import { errorResponse } from "../../../_lib/errors";
import { requireAdmin } from "../../../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Parses a single "bytes=start-end" range. Returns null if absent, "invalid" if unsatisfiable. */
function parseRange(header: string | null, size: number): { start: number; end: number } | null | "invalid" {
    if (!header) return null;
    const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!m || (m[1] === "" && m[2] === "")) return "invalid";

    let start: number;
    let end: number;
    if (m[1] === "") {
        // Suffix range: last N bytes.
        const suffix = Number(m[2]);
        if (suffix === 0) return "invalid";
        start = Math.max(0, size - suffix);
        end = size - 1;
    } else {
        start = Number(m[1]);
        end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
    }
    if (start >= size || start > end) return "invalid";
    return { start, end };
}

function toWebStream(path: string, opts?: { start: number; end: number }): ReadableStream {
    return Readable.toWeb(createReadStream(path, opts)) as ReadableStream;
}

export async function GET(
    req: Request,
    { params }: { params: Promise<{ runId: string }> }
) {
    try {
    await requireAdmin(req);
        const { runId } = await params;
        const state = await loadRunState(runId);
        const videoPath = state.artifacts.renderedVideoPath;

        if (!videoPath) {
            return NextResponse.json({ error: "Video not found" }, { status: 404 });
        }

        const { size } = await stat(videoPath);
        const baseHeaders = {
            "Content-Type": "video/mp4",
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
        };

        const range = parseRange(req.headers.get("range"), size);
        if (range === "invalid") {
            return new NextResponse(null, {
                status: 416,
                headers: { ...baseHeaders, "Content-Range": `bytes */${size}` },
            });
        }
        if (range) {
            return new NextResponse(toWebStream(videoPath, range), {
                status: 206,
                headers: {
                    ...baseHeaders,
                    "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
                    "Content-Length": String(range.end - range.start + 1),
                },
            });
        }

        return new NextResponse(toWebStream(videoPath), {
            headers: { ...baseHeaders, "Content-Length": String(size) },
        });
    } catch (error) {
        return errorResponse(error, "Serve video");
    }
}
