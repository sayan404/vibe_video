import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateText } from "../llm/claude.js";
import { framesAt } from "../utils/videoFrames.js";
import { z } from "zod";
import {
  StoryboardOutputSchema,
  type StoryboardOutput
} from "../nanobanana/storyboard.js";
import { RenderMetadataSchema, type RenderMetadata } from "../pipeline/render.js";

/**
 * Phase 5: Video Critique Engine (Claude, reviewing still frames of the render)
 *
 * Input:
 * - storyboard (Phase 2 output): validated
 * - renderMetadata (Phase 4 output): validated
 * - manimCode: python script (string)
 *
 * Output:
 * - STRICT JSON critique report (validated)
 *
 * Rules:
 * - Pure analysis: no code changes
 * - Must reference valid frame IDs
 */

export const VideoCritiqueInputSchema = z
  .object({
    storyboard: StoryboardOutputSchema,
    renderMetadata: RenderMetadataSchema,
    manimCode: z.string().min(1),
    videoPath: z.string().min(1)
  })
  .strict();

export type VideoCritiqueInput = z.infer<typeof VideoCritiqueInputSchema>;

export const VideoCritiqueOutputSchema = z
  .object({
    issues: z.array(
      z
        .object({
          frameId: z.number().int().positive(),
          type: z.enum(["timing", "clarity", "visual", "pedagogical"]),
          description: z.string().min(1),
          severity: z.preprocess((val) => {
            if (typeof val !== "string") return "medium";
            const s = val.toLowerCase();
            if (s === "low" || s === "medium" || s === "high") return s;
            if (s.includes("crit") || s.includes("urgent") || s.includes("major")) return "high";
            if (s.includes("minor")) return "low";
            return "medium";
          }, z.enum(["low", "medium", "high"])),
          suggestedFix: z.string().min(1)
        })
        .strict()
    )
  })
  .strict();

export type VideoCritiqueOutput = z.infer<typeof VideoCritiqueOutputSchema>;

export interface VideoCritiqueOptions {
  model?: string; // Claude model override; defaults to the task model in services/llm/claude.ts.
  framesPerScene?: number; // stills sampled per storyboard frame (default 2)
  promptTemplatePath?: string; // defaults to the prompt file next to this module
  debugPath?: string; // Optional path to log the generated prompt for debugging
  signal?: AbortSignal;
}

async function loadPromptTemplate(path: string): Promise<string> {
  return await readFile(path, "utf-8");
}

function defaultPromptPath(): string {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  return path.join(__dirname, "prompts", "critique.prompt.txt");
}

function fillTemplate(
  template: string,
  input: VideoCritiqueInput
): string {
  // Embed JSON verbatim so the model cannot “reinterpret” structure.
  return template.replace(
    "INPUT:",
    `INPUT:\n\nstoryboard:\n${JSON.stringify(input.storyboard, null, 2)}\n\nrenderMetadata:\n${JSON.stringify(
      input.renderMetadata,
      null,
      2
    )}\n\nmanimCode:\n${input.manimCode}\n\n`
  );
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  return trimmed.replace(/^```[a-zA-Z0-9_-]*\s*/m, "").replace(/```$/m, "").trim();
}

function parseStrictJson(text: string): unknown {
  return JSON.parse(stripCodeFences(text));
}

function assertIssueFrameIdsExist(
  storyboard: StoryboardOutput,
  output: VideoCritiqueOutput
): void {
  const valid = new Set<number>(storyboard.map((f) => f.frameId));
  const bad = output.issues.filter((i) => !valid.has(i.frameId));
  if (bad.length > 0) {
    throw new Error(
      `CRITIQUE_INVALID_FRAME_ID: issues reference unknown frameId(s): ${bad
        .map((b) => b.frameId)
        .join(", ")}`
    );
  }
}

/**
 * Sample points inside each storyboard frame's time window (from render metadata), so
 * every issue Claude reports can be tied back to a frameId.
 */
function scenePoints(meta: RenderMetadata, perScene: number): Array<{ seconds: number; label: string }> {
  const fractions = perScene <= 1 ? [0.5] : Array.from({ length: perScene }, (_, i) => 0.3 + (0.55 * i) / (perScene - 1));
  const points: Array<{ seconds: number; label: string }> = [];
  let t = 0;
  for (const scene of meta.sceneDurations) {
    for (const f of fractions) {
      const seconds = t + scene.durationSeconds * f;
      points.push({
        seconds,
        label: `[Frame ${scene.frameId} "${scene.sceneTitle}" at ${seconds.toFixed(1)}s]`
      });
    }
    t += scene.durationSeconds;
  }
  return points;
}

/**
 * Runs video critique with Claude and returns a validated result.
 *
 * Claude does not take video input, so the rendered MP4 is sampled into labelled
 * still frames (ffmpeg) that are sent alongside the storyboard, metadata and code.
 */
export async function runVideoCritique(
  rawInput: unknown,
  options: VideoCritiqueOptions = {}
): Promise<VideoCritiqueOutput> {
  const input = VideoCritiqueInputSchema.parse(rawInput);

  const promptTemplatePath = options.promptTemplatePath ?? defaultPromptPath();
  const template = await loadPromptTemplate(promptTemplatePath);
  const prompt =
    fillTemplate(template, input) +
    "\n\nNOTE: The rendered video is provided as still frames sampled from each storyboard frame's time window. " +
    "Each image is labelled with its frameId and timestamp.";

  if (options.debugPath) {
    const debugContent = `--- TEMPLATE ---\n${template}\n\n--- FINAL PROMPT ---\n${prompt}`;
    await writeFile(options.debugPath, debugContent, "utf-8");
  }

  console.log(`[VideoCritique] Sampling frames from: ${input.videoPath}`);
  const images = await framesAt(input.videoPath, scenePoints(input.renderMetadata, options.framesPerScene ?? 2));
  console.log(`[VideoCritique] Sending ${images.length} frame(s) for analysis.`);

  const modelText = await generateText({
    prompt,
    images,
    model: options.model,
    task: "critique"
  });

  const parsed = parseStrictJson(modelText);
  const output = VideoCritiqueOutputSchema.parse(parsed);
  assertIssueFrameIdsExist(input.storyboard, output);
  return output;
}
