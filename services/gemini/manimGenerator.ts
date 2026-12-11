import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateText } from "../llm/claude.js";
import { z } from "zod";
import { StoryboardOutputSchema, type StoryboardOutput } from "../nanobanana/storyboard.js";
import { prepareScriptForRender } from "../utils/manim.js";
import { manimKnowledge } from "../knowledge/index.js";

/**
 * Phase 3: Manim Code Generator (Claude)
 *
 * Input:
 * - Storyboard JSON array from Phase 2 (validated; durations follow the narration)
 *
 * Output:
 * - Fully executable Python Manim script (string)
 *
 * Guarantees (deterministic checks; the scene contract is in services/knowledge/manim-knowledge.md):
 * - The scene extends VVScene and imports vv_components
 * - Each frame maps to a `# Frame N: ...` comment
 * - Each frame opens with `self.begin_frame(N, durationSeconds)` (the storyboard's narration
 *   time) and closes with `self.end_frame()`
 *
 * The scene authoring guide is sent as a cached system prompt, the storyboard as a
 * cached prefix, so validation retries pay mostly cache-read prices.
 */

export const ManimGeneratorInputSchema = StoryboardOutputSchema;
export type ManimGeneratorInput = StoryboardOutput;

export const ManimGeneratorOutputSchema = z.string().min(1);
export type ManimGeneratorOutput = z.infer<typeof ManimGeneratorOutputSchema>;

export interface ManimGeneratorOptions {
  /** Claude model override; defaults to the task model in services/llm/claude.ts. */
  model?: string;
  /** Prompt template path. Defaults to the prompt file next to this module. */
  promptTemplatePath?: string;
  /**
   * Where to save the generated python file.
   * Defaults to "python/manim_renderer/storyboard_scene.py".
   */
  outputPath?: string;
  /** Abort signal for request cancellation/timeouts (caller-owned). */
  signal?: AbortSignal;
  /** Maximum number of attempts if validation fails. Defaults to 3. */
  maxRetries?: number;
  /** Pre-generated animation snippets from Phase 3.5 (optional ideas for the model). */
  snippetsContext?: string;
  /** Curriculum/audience block (see services/curriculum). */
  context?: string;
}

async function loadPromptTemplate(p: string): Promise<string> {
  return await readFile(p, "utf-8");
}

function defaultPromptPath(): string {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  return path.join(__dirname, "prompts", "manimGenerator.prompt.txt");
}

function fillTemplate(
  template: string,
  storyboard: ManimGeneratorInput,
  snippetsContext?: string,
  context?: string
): string {
  // Sketch image paths are local files the model cannot see; leave them out.
  const frames = storyboard.map(({ imagePath: _imagePath, ...f }) => f);
  return template
    .replaceAll("{{storyboardJson}}", () => JSON.stringify(frames, null, 2))
    .replaceAll("{{curriculumContext}}", () => context || "")
    .replaceAll("{{snippetsContext}}", () => snippetsContext || "");
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  return trimmed.replace(/^```[a-zA-Z0-9_-]*\s*/m, "").replace(/```$/m, "").trim();
}

function collectFrameMappingErrors(script: string, storyboard: ManimGeneratorInput): string[] {
  const errors: string[] = [];
  const frameMarkerRe = /^\s*#\s*Frame\s+(\d+)\s*:?\s*(.*)$/gm;
  const scriptFrameIds: number[] = [];
  for (const match of script.matchAll(frameMarkerRe)) scriptFrameIds.push(Number(match[1]));
  const storyboardFrameIds = new Set(storyboard.map((f) => f.frameId));

  for (const frame of storyboard) {
    if (!scriptFrameIds.includes(frame.frameId)) {
      errors.push(`Missing frame marker: # Frame ${frame.frameId}: ${frame.sceneTitle}`);
    }
  }
  const extraFrames = scriptFrameIds.filter((id) => !storyboardFrameIds.has(id));
  if (extraFrames.length > 0) {
    errors.push(`Script has extra frame marker(s) not in storyboard: Frame ${extraFrames.join(", Frame ")}`);
  }
  if (scriptFrameIds.length !== storyboard.length) {
    errors.push(
      `Frame count mismatch: storyboard has ${storyboard.length} frames, script has ${scriptFrameIds.length} frame markers`
    );
  }
  return errors;
}

/** Checks the VVScene frame contract: begin_frame(N, duration) per frame, matching end_frame calls. */
export function collectFrameContractErrors(
  script: string,
  storyboard: Array<{ frameId: number; durationSeconds: number }>
): string[] {
  const errors: string[] = [];
  if (!/^\s*from\s+vv_components\s+import\s+\*/m.test(script)) {
    errors.push("Missing `from vv_components import *` (second import line)");
  }
  if (!/class\s+StoryboardScene\s*\(\s*VVScene\s*\)/.test(script)) {
    errors.push("The scene must be declared as `class StoryboardScene(VVScene):`");
  }
  const begins = new Map<number, number>();
  for (const m of script.matchAll(/self\.begin_frame\(\s*(\d+)\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*\)/g)) {
    begins.set(Number(m[1]), Number(m[2]));
  }
  for (const frame of storyboard) {
    const got = begins.get(frame.frameId);
    if (got === undefined) {
      errors.push(`Missing self.begin_frame(${frame.frameId}, ${frame.durationSeconds}) for Frame ${frame.frameId}`);
    } else if (Math.abs(got - frame.durationSeconds) > 0.01) {
      errors.push(
        `Frame ${frame.frameId}: self.begin_frame(${frame.frameId}, ${got}) must use the storyboard duration ${frame.durationSeconds}`
      );
    }
  }
  const ends = (script.match(/self\.end_frame\(/g) ?? []).length;
  if (ends < storyboard.length) {
    errors.push(`Every frame must end with self.end_frame(): found ${ends} for ${storyboard.length} frames`);
  }
  return errors;
}

function collectImprovisationErrors(script: string): string[] {
  const errors: string[] = [];
  const banned = ["```", "<html", "</"];
  for (const marker of banned) {
    if (script.toLowerCase().includes(marker.toLowerCase())) {
      errors.push(`Disallowed marker found: ${marker}`);
    }
  }
  return errors;
}

export function validateScript(script: string, storyboard: ManimGeneratorInput): string[] {
  return [
    ...collectImprovisationErrors(script),
    ...collectFrameMappingErrors(script, storyboard),
    ...collectFrameContractErrors(script, storyboard),
  ];
}

function buildValidationFeedback(errors: string[]): string {
  return `
PREVIOUS ATTEMPT FAILED - The generated script has the following validation errors:

${errors.map((e, i) => `${i + 1}. ${e}`).join("\n")}

Fix ALL of these issues and output the COMPLETE Python script again.
Remember:
- Every frame MUST have the exact comment format: # Frame <frameId>: <sceneTitle>
- Every frame MUST open with self.begin_frame(<frameId>, <durationSeconds>) and close with self.end_frame()
- Do NOT include markdown code fences or HTML tags
- Output ONLY the Python code, nothing else
`;
}

async function ensureParentDir(p: string): Promise<void> {
  const dir = path.dirname(p);
  if (dir) await mkdir(dir, { recursive: true });
}

/**
 * Generate a Manim script with Claude from a storyboard, validate the frame contract,
 * and save it.
 */
export async function runManimCodeGenerator(
  rawStoryboard: unknown,
  options: ManimGeneratorOptions = {}
): Promise<{ pythonScript: string; savedTo: string }> {
  const storyboard = ManimGeneratorInputSchema.parse(rawStoryboard);

  const promptTemplatePath = options.promptTemplatePath ?? defaultPromptPath();
  const outputPath = options.outputPath ?? "python/manim_renderer/storyboard_scene.py";
  const maxRetries = options.maxRetries ?? 3;

  const template = await loadPromptTemplate(promptTemplatePath);
  const textPrompt = fillTemplate(template, storyboard, options.snippetsContext, options.context);

  let lastErrors: string[] = [];
  let script: string | null = null;
  let feedback = "";

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    console.log(`[ManimGenerator] Attempt ${attempt}/${maxRetries}...`);

    const modelText = await generateText({
      cachedSystem: manimKnowledge(),
      cachedPrefix: textPrompt,
      prompt: feedback,
      model: options.model,
      task: "codegen",
      label: `manim-codegen-${attempt}`,
    });

    script = ManimGeneratorOutputSchema.parse(prepareScriptForRender(stripCodeFences(modelText)));
    const errors = validateScript(script, storyboard);
    if (errors.length === 0) {
      lastErrors = [];
      console.log(`[ManimGenerator] Validation passed on attempt ${attempt}`);
      break;
    }

    lastErrors = errors;
    console.warn(`[ManimGenerator] Attempt ${attempt} failed validation with ${errors.length} error(s):`);
    errors.forEach((e, i) => console.warn(`  ${i + 1}. ${e}`));
    if (attempt < maxRetries) feedback = buildValidationFeedback(errors);
  }

  if (lastErrors.length > 0 || !script) {
    throw new Error(`MANIM_SCRIPT_VALIDATION_FAILED after ${maxRetries} attempts:\n${lastErrors.join("\n")}`);
  }

  await ensureParentDir(outputPath);
  await writeFile(outputPath, script, "utf-8");

  return { pythonScript: script, savedTo: outputPath };
}
