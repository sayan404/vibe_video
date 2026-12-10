import { spawn } from "node:child_process";
import type { ClaudeImage } from "../llm/claude.js";

/**
 * Claude reads images, not video: these helpers turn a rendered MP4 into a handful
 * of still frames (JPEG, base64) using the ffmpeg/ffprobe the pipeline already needs.
 */

function run(cmd: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    proc.stdout.on("data", (d: Buffer) => out.push(d));
    proc.stderr.on("data", (d) => (err += String(d)));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`${cmd} exited with ${code}: ${err.slice(-500)}`));
    });
  });
}

export async function probeDurationSeconds(videoPath: string): Promise<number> {
  const out = await run("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    videoPath,
  ]);
  const seconds = Number(out.toString().trim());
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`Could not read duration of ${videoPath}`);
  return seconds;
}

/** Grabs one JPEG frame at `seconds`, scaled to `width` px wide. */
export async function grabFrame(videoPath: string, seconds: number, width = 960): Promise<string> {
  const jpeg = await run("ffmpeg", [
    "-v", "error",
    "-ss", seconds.toFixed(2),
    "-i", videoPath,
    "-frames:v", "1",
    "-vf", `scale=${width}:-2`,
    "-f", "image2pipe",
    "-vcodec", "mjpeg",
    "pipe:1",
  ]);
  if (jpeg.length === 0) throw new Error(`No frame at ${seconds}s in ${videoPath}`);
  return jpeg.toString("base64");
}

/** Frames at specific timestamps, each labelled for the prompt. */
export async function framesAt(
  videoPath: string,
  points: Array<{ seconds: number; label: string }>
): Promise<ClaudeImage[]> {
  const images: ClaudeImage[] = [];
  for (const p of points) {
    images.push({ mediaType: "image/jpeg", data: await grabFrame(videoPath, p.seconds), label: p.label });
  }
  return images;
}

/** `count` frames spread evenly across the video (avoiding the very first/last frame). */
export async function sampleFrames(videoPath: string, count = 8): Promise<ClaudeImage[]> {
  const duration = await probeDurationSeconds(videoPath);
  const points = Array.from({ length: count }, (_, i) => {
    const seconds = ((i + 0.5) / count) * duration;
    return { seconds, label: `[Video frame ${i + 1}/${count} at ${seconds.toFixed(1)}s]` };
  });
  return framesAt(videoPath, points);
}
