import { createReadStream } from "fs";
import { stat } from "fs/promises";
import { NextResponse } from "next/server";
import { Readable } from "stream";

/** Parses a single "bytes=start-end" range. Returns null if absent, "invalid" if unsatisfiable. */
export function parseRange(header: string | null, size: number): { start: number; end: number } | null | "invalid" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return "invalid";
  let start: number;
  let end: number;
  if (m[1] === "") {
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

/** Streams a file with range support (seeking in the video player). */
export async function serveFile(
  req: Request,
  path: string,
  opts: { contentType: string; downloadName?: string; cacheSeconds?: number }
): Promise<NextResponse> {
  const { size } = await stat(path);
  const headers: Record<string, string> = {
    "Content-Type": opts.contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": opts.cacheSeconds ? `private, max-age=${opts.cacheSeconds}` : "no-store",
    "Content-Disposition": opts.downloadName ? `attachment; filename="${opts.downloadName}"` : "inline",
    "X-Content-Type-Options": "nosniff",
  };
  const range = parseRange(req.headers.get("range"), size);
  if (range === "invalid") {
    return new NextResponse(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
  }
  if (range) {
    return new NextResponse(toWebStream(path, range), {
      status: 206,
      headers: {
        ...headers,
        "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
        "Content-Length": String(range.end - range.start + 1),
      },
    });
  }
  return new NextResponse(toWebStream(path), { headers: { ...headers, "Content-Length": String(size) } });
}
