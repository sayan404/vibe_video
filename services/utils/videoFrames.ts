import path from "node:path";
import type { ClaudeImage } from "../llm/claude.js";
import { hostPath, runInSandboxOrThrow, type HostPath, type SandboxTool } from "../sandbox/runner.js";

/**
 * Claude reads images, not video: these helpers turn a rendered MP4 into a handful
 * of still frames (JPEG, base64) with ffmpeg/ffprobe, run in the sandbox (in docker
 * mode, inside the run's own container) with access limited to the video's folder.
 */

async function run(tool: SandboxTool, videoPath: string, args: Array<string | HostPath>): Promise<Buffer> {
  const result = await runInSandboxOrThrow({
    tool,
    label: `frames-${tool}`,
    workDir: path.dirname(path.resolve(videoPath)),
    timeoutMs: 60 * 1000,
    args,
  });
  return result.stdout;
}

export async function probeDurationSeconds(videoPath: string): Promise<number> {
  const out = await run("ffprobe", videoPath, [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    hostPath(videoPath),
  ]);
  const seconds = Number(out.toString().trim());
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`Could not read duration of ${videoPath}`);
  return seconds;
}

/** Grabs one JPEG frame at `seconds`, scaled to `width` px wide. */
export async function grabFrame(videoPath: string, seconds: number, width = 960): Promise<string> {
  const jpeg = await run("ffmpeg", videoPath, [
    "-v", "error",
    "-ss", seconds.toFixed(2),
    "-i", hostPath(videoPath),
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
