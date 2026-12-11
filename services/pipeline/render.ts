import { mkdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { buildRenderEnv, hostPath, runInSandbox } from "../sandbox/runner.js";
import { TimelineSchema } from "./captions.js";

export const RenderMetadataSchema = z
  .object({
    ok: z.boolean(),
    exitCode: z.number().int(),
    elapsedSeconds: z.number().finite().nonnegative(),
    totalDuration: z.number().finite().nonnegative(),
    sceneDurations: z
      .array(
        z
          .object({
            frameId: z.number().int().positive(),
            sceneTitle: z.string().min(1),
            durationSeconds: z.number().finite().positive()
          })
          .strict()
      )
      .nonempty(),
    frameCount: z.number().int().positive(),
    stdout: z.string(),
    stderr: z.string(),
    /** Real frame timings, still time and layout issues recorded by VVScene (null for older scripts). */
    timeline: TimelineSchema.nullable().optional()
  })
  .strict();

export type RenderQuality = "low" | "medium" | "high" | "ultra";

/** Manim's output folder name per quality preset. */
export const QUALITY_DIR: Record<RenderQuality, string> = {
  low: "480p15",
  medium: "720p30",
  high: "1080p60",
  ultra: "2160p60"
};

/** Quality of the final render (default 720p30); VV_FINAL_QUALITY overrides it. */
export function finalRenderQuality(): RenderQuality {
  const q = process.env.VV_FINAL_QUALITY as RenderQuality | undefined;
  return q && q in QUALITY_DIR ? q : "medium";
}

export type RenderMetadata = z.infer<typeof RenderMetadataSchema>;

export interface ManimRenderInput {
  /**
   * Path to the generated Manim python script.
   * Default: "python/manim_renderer/storyboard_scene.py"
   */
  scriptPath?: string;
  /**
   * Scene class name within the script.
   * Default: "StoryboardScene"
   */
  sceneName?: string;
  /**
   * Manim quality preset (mapped by python entrypoint).
   * Default: "low"
   */
  quality?: RenderQuality;
  /**
   * Optional media_dir override passed to Manim.
   * Default: "python/manim_renderer/media"
   */
  mediaDir?: string;
  /**
   * Directory the render may access (mounted at /work in docker mode). Must contain
   * scriptPath and mediaDir. Default: the parent of mediaDir (the run directory).
   */
  workDir?: string;
}

export interface ManimRenderOptions {
  /**
   * Timeout per attempt.
   * Default: 10 minutes
   */
  timeoutMs?: number;
  /**
   * Number of retries after a failure (exit != 0 or invalid JSON payload).
   * Default: 1
   */
  retries?: number;
  /**
   * Backoff base delay (ms). attemptN waits attemptIndex * backoffMs.
   * Default: 1500
   */
  backoffMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

// Kept for callers that imported it from here; the sandbox owns it now.
export { buildRenderEnv };

async function runOnce(
  input: Required<ManimRenderInput>,
  timeoutMs: number
): Promise<{ rawStdout: string; rawStderr: string; exitCode: number | null; timedOut: boolean }> {
  // The script is AI-generated: it runs only inside the sandbox (see services/sandbox).
  const result = await runInSandbox({
    tool: "render",
    label: "manim-render",
    workDir: input.workDir,
    timeoutMs,
    args: [
      "--script", hostPath(input.scriptPath),
      "--scene", input.sceneName,
      "--quality", input.quality,
      "--media_dir", hostPath(input.mediaDir),
    ],
  });
  return {
    rawStdout: result.stdout.toString("utf-8"),
    rawStderr: result.stderr,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
  };
}

/**
 * Phase 4: Manim Render Executor (NO AI)
 *
 * Responsibilities:
 * - Invoke Python Manim via child_process
 * - Capture stdout/stderr
 * - Detect render failure
 * - Extract metadata: totalDuration, sceneDurations, frameCount (from python JSON payload)
 * - Timeout + retry handling
 */
export async function runManimRenderExecutor(
  input: ManimRenderInput = {},
  options: ManimRenderOptions = {}
): Promise<RenderMetadata> {
  const resolved: Required<ManimRenderInput> = {
    scriptPath: input.scriptPath ?? "python/manim_renderer/storyboard_scene.py",
    sceneName: input.sceneName ?? "StoryboardScene",
    quality: input.quality ?? "low",
    mediaDir: input.mediaDir ?? "python/manim_renderer/media",
    workDir: ""
  };
  resolved.workDir = input.workDir ?? path.dirname(path.resolve(resolved.mediaDir));

  await ensureDir(resolved.mediaDir);

  const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
  const retries = options.retries ?? 1;
  const backoffMs = options.backoffMs ?? 1500;

  let lastError: unknown = undefined;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      await sleep(attempt * backoffMs);
    }

    const { rawStdout, rawStderr, exitCode, timedOut } = await runOnce(resolved, timeoutMs);

    if (timedOut) {
      lastError = new Error(`MANIM_RENDER_TIMEOUT after ${timeoutMs}ms`);
      continue;
    }

    // Python prints a single JSON object to stdout even on failures.
    try {
      const parsed = JSON.parse(rawStdout) as unknown;
      const meta = RenderMetadataSchema.parse(parsed);

      // If Manim failed, treat as failure (retryable) but return metadata if no retries left.
      if (!meta.ok || meta.exitCode !== 0) {
        lastError = new Error(
          `MANIM_RENDER_FAILED: exitCode=${meta.exitCode}\n${meta.stderr || meta.stdout}`.trim()
        );
        if (attempt < retries) continue;
        throw lastError;
      }

      return meta;
    } catch (e) {
      console.log("MANIM_RENDER_INVALID_PAYLOAD ------ start");
      console.log(e);
      console.log(rawStdout);
      console.log(rawStderr);
      console.log(exitCode);
      console.log(timedOut);
      console.log("MANIM_RENDER_INVALID_PAYLOAD ------ end");
      // If stdout isn't valid JSON, fall back to including stderr/stdout context.
      let errorMessage = `MANIM_RENDER_INVALID_PAYLOAD: ${String(e)}\nstdout:\n${rawStdout}\nstderr:\n${rawStderr}`.trim();

      // Detection for missing FFmpeg or LaTeX (WinError 2)
      if (errorMessage.includes("WinError 2") || errorMessage.includes("FileNotFoundError") || errorMessage.includes("file not found")) {
        if (errorMessage.includes("tex_file_writing.py") || errorMessage.includes("compile_tex")) {
          errorMessage += "\n\n[DIAGNOSTIC] LaTeX (MikTeX/TeX Live) is likely missing. Manim requires LaTeX for some components (MathTex, Tex, NumberLine labels).\n[FIX] Please either install MikTeX or ensure your script ONLY uses 'Text' (Pango) objects. Use 'label_constructor=Text' for NumberLine.";
        } else {
          errorMessage += "\n\n[DIAGNOSTIC] FFmpeg is likely missing from your system PATH. Manim requires FFmpeg for final video assembly.\n[FIX] Please run 'winget install ffmpeg' in your terminal and RESTART your terminal/IDE.";
        }
      }

      lastError = new Error(errorMessage);
      if (attempt < retries) continue;
      throw lastError;
    }
  }

  // Should be unreachable.
  throw lastError ?? new Error("MANIM_RENDER_FAILED: unknown error");
}

// ---- dry-run probe ----------------------------------------------------------------

const ProbeMessageSchema = z.object({ line: z.number().int().nullable().optional(), message: z.string() }).passthrough();

export const ProbeReportSchema = z
  .object({
    ok: z.boolean(),
    lint: z
      .object({
        errors: z.array(ProbeMessageSchema),
        warnings: z.array(ProbeMessageSchema),
        usesVVScene: z.boolean()
      })
      .passthrough()
      .nullable(),
    runtimeError: z
      .object({
        message: z.string(),
        line: z.number().int().nullable().optional(),
        code: z.string().nullable().optional(),
        traceback: z.string().optional()
      })
      .passthrough()
      .nullable(),
    timeline: TimelineSchema.nullable(),
    elapsedSeconds: z.number().optional()
  })
  .passthrough();

export type ProbeReport = z.infer<typeof ProbeReportSchema>;

/**
 * Lints the script and runs construct() without drawing anything (seconds, not
 * minutes): catches crashes, layout problems and timing problems before the render.
 */
export async function runManimProbe(input: {
  scriptPath: string;
  mediaDir: string;
  workDir?: string;
  sceneName?: string;
  timeoutMs?: number;
}): Promise<ProbeReport> {
  await ensureDir(input.mediaDir);
  const workDir = input.workDir ?? path.dirname(path.resolve(input.mediaDir));
  const result = await runInSandbox({
    tool: "render",
    label: "manim-probe",
    workDir,
    timeoutMs: input.timeoutMs ?? 5 * 60 * 1000,
    args: [
      "--script", hostPath(input.scriptPath),
      "--scene", input.sceneName ?? "StoryboardScene",
      "--media_dir", hostPath(input.mediaDir),
      "--probe",
    ],
  });
  const stdout = result.stdout.toString("utf-8");
  if (result.timedOut) {
    return {
      ok: false, lint: null, timeline: null,
      runtimeError: { message: "The dry run timed out: the scene probably loops forever or builds far too many objects." },
    };
  }
  try {
    return ProbeReportSchema.parse(JSON.parse(stdout));
  } catch (e) {
    throw new Error(
      `MANIM_PROBE_INVALID_PAYLOAD: ${String(e)}\nstdout:\n${stdout.slice(-2000)}\nstderr:\n${result.stderr.slice(-2000)}`
    );
  }
}
