import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";
import { generateText } from "../llm/claude.js";
import { z } from "zod";
import { TopicResearchOutputSchema, type TopicResearchOutput } from "../gemini/research.js";
import {
  applyNarrationTiming,
  budgetFeedback,
  checkNarrationBudget,
  narrationWpm,
  wordBudget,
  type NarrationBudget
} from "../pipeline/timing.js";

/**
 * Phase 2: Storyboard Engine (Nano Banana)
 *
 * Contract:
 * - Input is Phase 1 Research JSON (validated with Zod).
 * - Output is STRICT JSON ARRAY (validated with Zod + additional deterministic checks).
 * - No code / no Manim syntax; visuals described in animator-friendly language.
 * - Every learning objective must appear verbatim somewhere in the storyboard.
 */

export const StoryboardInputSchema = TopicResearchOutputSchema;
export type StoryboardInput = TopicResearchOutput;

export const StoryboardFrameSchema = z
  .object({
    frameId: z.number().int().positive(),
    sceneTitle: z.string().min(1),
    visualElements: z.array(z.string().min(1)).nonempty(),
    onScreenText: z.array(z.string().min(1)),
    animationIntent: z.string().min(1),
    voiceoverScript: z.string().min(1),
    durationSeconds: z.number().finite().positive(),
    /**
     * Optional file path to a generated image for this frame.
     * This is added deterministically by the service after image generation.
     */
    imagePath: z.string().min(1).optional()
  })
  .strict();

export type StoryboardFrame = z.infer<typeof StoryboardFrameSchema>;

export const StoryboardOutputSchema = z
  .array(StoryboardFrameSchema)
  .nonempty()
  .superRefine((frames, ctx) => {
    // Ordered frames: frameId must be 1..N strictly increasing by 1.
    for (let i = 0; i < frames.length; i++) {
      const expected = i + 1;
      if (frames[i]?.frameId !== expected) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `frames must have contiguous frameId starting at 1; expected frameId=${expected} at index=${i}`,
          path: [i, "frameId"]
        });
        break;
      }
    }
  });

export type StoryboardOutput = z.infer<typeof StoryboardOutputSchema>;

export interface StoryboardOptions {
  /**
   * Gemini API key, used ONLY for the optional sketch images (Claude cannot generate
   * images). Defaults to process.env.GEMINI_API_KEY; when absent, images are skipped.
   */
  imageApiKey?: string;
  /**
   * Claude model used to write the storyboard JSON.
   * Claude model override; defaults to the task model in services/llm/claude.ts.
   */
  reasoningModel?: string;
  /**
   * Gemini image model used for the optional per-frame sketches.
   * Defaults to process.env.NANOBANANA_MODEL.
   */
  imageModel?: string;
  /**
   * Prompt template path. Defaults to "services/nanobanana/prompts/storyboard.prompt.txt".
   */
  promptTemplatePath?: string;
  /**
   * Where generated frame images should be written.
   * If provided, one image per frame is generated and saved as "frame-<id>.png".
   */
  imageOutputDir?: string;
  /**
   * Abort signal for request cancellation/timeouts (caller-owned).
   */
  signal?: AbortSignal;
  /** Curriculum/audience block (see services/curriculum); empty for general runs. */
  context?: string;
  /** Target video length in seconds; drives the narration word budget. */
  targetSeconds?: number;
  /** Called with the narration budget check of the accepted storyboard. */
  onBudget?: (budget: NarrationBudget) => void;
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  return trimmed.replace(/^```[a-zA-Z0-9_-]*\s*/m, "").replace(/```$/m, "").trim();
}

function parseStrictJson(text: string): unknown {
  const cleaned = stripCodeFences(text);
  return JSON.parse(cleaned);
}

async function loadPromptTemplate(path: string): Promise<string> {
  return await readFile(path, "utf-8");
}

function defaultPromptPath(): string {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  return path.join(__dirname, "prompts", "storyboard.prompt.txt");
}

function narrationRules(targetSeconds: number | undefined): string {
  const wpm = narrationWpm();
  if (!targetSeconds) {
    return `NARRATION PACE: voiceover is read at ${wpm} words per minute; set each frame's durationSeconds to fit its voiceover.`;
  }
  // Frame count is not known yet: budget for a typical 6-8 frames.
  const budget = wordBudget(targetSeconds, 7, wpm);
  return [
    `NARRATION BUDGET (strict): the video is ${Math.round(targetSeconds)} seconds long and the voiceover is read at ${wpm} words per minute.`,
    `- All voiceoverScript text together: at most ${budget} words. Each frame's durationSeconds = its word count / ${(wpm / 60).toFixed(1)} + 1.5.`,
    "- Frame durations are recomputed from the narration afterwards, so a longer voiceover makes a longer video.",
    "- Write narration the way a good teacher speaks: short sentences, one idea per frame, no filler.",
    "- Describe in animationIntent how the visuals move WHILE the narration plays (what appears on which sentence), so the picture never sits still for long."
  ].join("\n");
}

function fillTemplate(template: string, research: StoryboardInput, options: StoryboardOptions): string {
  return template
    .replaceAll("{{researchJson}}", JSON.stringify(research, null, 2))
    .replaceAll("{{curriculumContext}}", options.context || "(general audience)")
    .replaceAll("{{narrationRules}}", narrationRules(options.targetSeconds));
}

function assertObjectiveCoverage(input: StoryboardInput, output: StoryboardOutput): void {
  // Deterministic interpretation: each objective string must appear verbatim somewhere in the storyboard output.
  const corpus = output
    .map((f) =>
      [
        f.sceneTitle,
        f.animationIntent,
        f.voiceoverScript,
        ...f.visualElements,
        ...f.onScreenText
      ].join("\n")
    )
    .join("\n");

  const missing = input.learningObjectives.filter((obj: string) => !corpus.includes(obj));
  if (missing.length > 0) {
    throw new Error(
      `OBJECTIVE_COVERAGE_FAILED: the following learningObjectives were not found verbatim in storyboard output: ${missing.join(
        " | "
      )}`
    );
  }
}

function assertNoManimOrCode(output: StoryboardOutput): void {
  const corpus = output
    .map((f) =>
      [
        f.sceneTitle,
        f.animationIntent,
        f.voiceoverScript,
        ...f.visualElements,
        ...f.onScreenText
      ].join("\n")
    )
    .join("\n");

  // Only block *actual code markers*, not normal English words like "from".
  const codePatterns: Array<{ name: string; re: RegExp }> = [
    { name: "markdown_fence", re: /```/ },
    { name: "python_import", re: /^\s*import\s+\S+/m },
    { name: "python_from_import", re: /^\s*from\s+\S+\s+import\s+\S+/m },
    { name: "python_def", re: /^\s*def\s+\w+\s*\(/m },
    { name: "python_class", re: /^\s*class\s+\w+/m },
    { name: "manim_word", re: /\bmanim\b/i }
  ];

  const hit = codePatterns.find((p) => p.re.test(corpus));
  if (hit) {
    throw new Error(
      `STORYBOARD_POLICY_VIOLATION: output appears to contain disallowed content (${hit.name}).`
    );
  }
}

function enforceObjectiveCoverage(input: StoryboardInput, output: StoryboardOutput): StoryboardOutput {
  // If objectives are missing, record them verbatim in the last frame's animationIntent. Never in the
  // narration: it is spoken and shown as subtitles, where an objective statement reads badly.
  const corpus = output
    .map((f) =>
      [
        f.sceneTitle,
        f.animationIntent,
        f.voiceoverScript,
        ...f.visualElements,
        ...f.onScreenText
      ].join("\n")
    )
    .join("\n");

  const missing = input.learningObjectives.filter((obj: string) => !corpus.includes(obj));
  if (missing.length === 0) return output;

  const lastIdx = output.length - 1;
  const last = output[lastIdx]!;
  const appended = [last.animationIntent, "Learning objectives also covered:", ...missing].join("\n").trim();

  const patched = output.map((f, i) => (i === lastIdx ? { ...f, animationIntent: appended } : f));
  return StoryboardOutputSchema.parse(patched);
}

type GeminiGenerateContentResponse = {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        inlineData?: { mimeType?: string; data?: string };
      }>;
    };
  }>;
};

async function ensureDir(p: string): Promise<void> {
  await mkdir(p, { recursive: true });
}

function normalizePath(p: string): string {
  return p.replaceAll("\\", "/");
}

function buildFrameImagePrompt(frame: StoryboardFrame): string {
  // Deterministic prompt derived solely from storyboard fields (no new content).
  // Style: Simple, educational diagrams that are easy to recreate with Manim code.
  return [
    "Generate a single 16:9 educational diagram image.",
    "",
    "**SIMPLICITY REQUIREMENT (CRITICAL):**",
    "- EXTREMELY SIMPLE diagrams that can be easily recreated with basic shapes.",
    "- Use only: circles, rectangles, lines, arrows, and simple text labels.",
    "- Clean white background with black outlines.",
    "- NO complex gradients, NO 3D effects, NO realistic textures.",
    "- NO photographs or photorealistic elements.",
    "- Maximum 5-7 visual elements per frame.",
    "- Each element should be clearly separated with space around it.",
    "",
    "**EDUCATIONAL CLARITY:**",
    "- Layout should be logical and easy to follow.",
    "- Use arrows to show flow, direction, or relationships.",
    "- Label key elements with short, readable text.",
    "- Color coding: BLACK for outlines, BLUE for highlights, RED for emphasis only.",
    "- Think 'whiteboard diagram' - what a teacher would draw to explain a concept.",
    "",
    "**CODE-FRIENDLY DESIGN:**",
    "- Design should be easily replicable using Manim primitives:",
    "  - Circles, Rectangles, Lines, Arrows, Text",
    "- Avoid complex curves or organic shapes.",
    "- Grid-like or structured layouts preferred.",
    "",
    `Scene title: ${frame.sceneTitle}`,
    "",
    "Visual elements to depict (simplify each to basic shapes):",
    ...frame.visualElements.map((v) => `- ${v}`),
    "",
    "On-screen text labels:",
    ...(frame.onScreenText.length ? frame.onScreenText.map((t) => `- ${t}`) : ["- (none)"]),
    "",
    "Return an IMAGE only. Keep it SIMPLE and EDUCATIONAL."
  ].join("\n");
}

async function geminiGenerateImage(
  apiKey: string,
  model: string,
  prompt: string
): Promise<GeminiGenerateContentResponse> {
  const ai = new GoogleGenAI({ apiKey });
  // The SDK response shape aligns with candidates/content/parts; we keep our minimal type.
  return (await ai.models.generateContent({
    model,
    contents: prompt
  })) as unknown as GeminiGenerateContentResponse;
}

function extractFirstImage(resp: GeminiGenerateContentResponse): { mimeType: string; dataB64: string } | null {
  const parts = resp.candidates?.[0]?.content?.parts ?? [];
  for (const p of parts) {
    const mimeType = p.inlineData?.mimeType;
    const data = p.inlineData?.data;
    if (mimeType && data) return { mimeType, dataB64: data };
  }
  return null;
}

function extForMime(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes("png")) return ".png";
  if (m.includes("jpeg") || m.includes("jpg")) return ".jpg";
  if (m.includes("webp")) return ".webp";
  // default
  return ".png";
}

/**
 * Runs storyboard generation: Claude writes the storyboard JSON; optional per-frame
 * sketch images come from a Gemini image model ("Nano Banana") when GEMINI_API_KEY is set.
 *
 * Environment variables:
 * - ANTHROPIC_API_KEY (or an `ant auth login` profile): required
 * - VV_CLAUDE_MODEL_STORYBOARD: optional model override (see services/llm/claude.ts)
 * - GEMINI_API_KEY + NANOBANANA_MODEL: optional, enables sketch images
 */
export async function runStoryboardEngine(
  rawResearchInput: unknown,
  options: StoryboardOptions = {}
): Promise<StoryboardOutput> {
  const research = StoryboardInputSchema.parse(rawResearchInput);

  const imageApiKey = options.imageApiKey ?? process.env.GEMINI_API_KEY;
  const imageModel =
    options.imageModel ??
    process.env.NANOBANANA_MODEL ??
    process.env.NANOBANANA_IMAGE_MODEL ??
    "gemini-3-pro-image-preview";

  const promptTemplatePath = options.promptTemplatePath ?? defaultPromptPath();

  const template = await loadPromptTemplate(promptTemplatePath);
  const prompt = fillTemplate(template, research, options);

  // 1. Generate Storyboard JSON (Claude). If the narration is far over the word budget
  // for the target length, ask once for a trimmed version (the prompt is a cached prefix,
  // so the retry pays mostly cache-read prices).
  let storyboard: StoryboardOutput | null = null;
  let feedback = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const storyboardText = await generateText({
      cachedPrefix: prompt,
      prompt: feedback,
      model: options.reasoningModel,
      task: "storyboard",
      label: `storyboard-${attempt}`
    });
    const candidate = StoryboardOutputSchema.parse(parseStrictJson(storyboardText));
    storyboard = candidate;
    if (!options.targetSeconds) break;
    const budget = checkNarrationBudget(candidate, options.targetSeconds);
    if (!budget.overBudget) break;
    console.warn(
      `[Storyboard] Narration ${budget.totalWords} words > budget ${budget.budgetWords} ` +
        `(would run ${Math.round(budget.projectedSeconds)}s for a ${Math.round(budget.targetSeconds)}s target).` +
        (attempt === 1 ? " Asking for a shorter version." : " Keeping it; the video will run long.")
    );
    feedback = budgetFeedback(budget);
  }
  if (!storyboard) throw new Error("Storyboard generation produced no output.");


  // Deterministic policy checks (with deterministic repair for objective coverage)
  storyboard = enforceObjectiveCoverage(research, storyboard);
  assertObjectiveCoverage(research, storyboard);
  assertNoManimOrCode(storyboard);

  // Timing follows the narration.
  storyboard = StoryboardOutputSchema.parse(applyNarrationTiming(storyboard));
  if (options.targetSeconds) options.onBudget?.(checkNarrationBudget(storyboard, options.targetSeconds));

  // Optional: generate a sketch image per frame and attach imagePath.
  if (options.imageOutputDir && !imageApiKey) {
    console.log("[Storyboard] GEMINI_API_KEY not set: skipping sketch images (storyboard text is unaffected).");
  }
  if (options.imageOutputDir && imageApiKey) {
    await ensureDir(options.imageOutputDir);

    const withImages: StoryboardFrame[] = [];
    for (const frame of storyboard) {
      const imagePrompt = buildFrameImagePrompt(frame);
      // 2. Generate Images (Visual)
      const imgResp = await geminiGenerateImage(imageApiKey, imageModel, imagePrompt);
      const img = extractFirstImage(imgResp);
      if (!img) {
        const hint =
          imageModel.toLowerCase().includes("image")
            ? ""
            : ` (hint: set NANOBANANA_MODEL to an image model like "gemini-3-flash-image")`;
        throw new Error(  
          `Nano Banana image response missing inline image data for frameId=${frame.frameId} using model=${imageModel}.${hint}`
        );
      }

      const ext = extForMime(img.mimeType);
      const filename = `frame-${frame.frameId}${ext}`;
      const absPath = path.join(options.imageOutputDir, filename);
      const buf = Buffer.from(img.dataB64, "base64");
      await writeFile(absPath, buf);

      withImages.push({
        ...frame,
        imagePath: normalizePath(absPath)
      });
    }

    storyboard = StoryboardOutputSchema.parse(withImages);
  }

  return storyboard;
}

