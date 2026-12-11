import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateJson } from "../llm/claude.js";
import { z } from "zod";
import { createTwoFilesPatch } from "diff";
import { VideoCritiqueOutputSchema, type VideoCritiqueOutput } from "../critique/critique.js";
import { StoryboardOutputSchema } from "../nanobanana/storyboard.js";
import { prepareScriptForRender } from "../utils/manim.js";

export const IterationInputSchema = z
  .object({
    originalManimCode: z.string().min(1),
    critique: VideoCritiqueOutputSchema,
    storyboard: StoryboardOutputSchema,
    compilationError: z.string().optional()
  })
  .strict();

export type IterationInput = z.infer<typeof IterationInputSchema>;

export const IterationOutputSchema = z
  .object({
    updatedCode: z.string().min(1),
    changeLog: z.array(z.string().min(1))
  })
  .strict();

export type IterationOutput = z.infer<typeof IterationOutputSchema>;

export interface IterationOptions {
  model?: string; // Claude model override; defaults to the task model in services/llm/claude.ts.
  promptTemplatePath?: string; // defaults to the prompt file next to this module
  /**
   * If provided, safety-validated code will be written here.
   * This is the "overwrite" target (caller controls which file).
   */
  outputPath?: string;
  /**
   * Optional: also emit a unified diff string (returned in result).
   */
  includeDiff?: boolean;
  /**
   * Maximum number of retry attempts if safety validation fails.
   * Defaults to 3.
   */
  maxRetries?: number;
  signal?: AbortSignal;
}

async function loadPromptTemplate(path: string): Promise<string> {
  return await readFile(path, "utf-8");
}

function defaultPromptPath(): string {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  return path.join(__dirname, "prompts", "refine.prompt.txt");
}

function fillTemplate(template: string, input: IterationInput): string {
  const frameDescriptions = input.storyboard.map((f) => {
    return `Frame ${f.frameId}:
- Title: ${f.sceneTitle}
- Visuals: ${f.visualElements.join(", ")}
- Text: ${f.onScreenText.join(", ")}
- Intent: ${f.animationIntent}`;
  }).join("\n\n");

  return template
    .replaceAll("{{originalManimCode}}", input.originalManimCode)
    .replaceAll("{{critiqueJson}}", JSON.stringify(input.critique, null, 2))
    .replaceAll("{{storyboardDescription}}", frameDescriptions)
    .replaceAll("{{compilationError}}", input.compilationError ? `\nCRITICAL FIX: The previous code failed to compile with this error:\n${input.compilationError}\n\nYou MUST fix this error while also addressing the critique.` : "");
}

function splitIntoFrameBlocks(code: string): Array<{ frameId: number; headerLine: string; block: string }> {
  const lines = code.split(/\r?\n/);
  const frameHeaderRe = /^\s*#\s*Frame\s+(\d+)\s*:?\s*(.*)$/i;

  const indices: Array<{ idx: number; frameId: number; headerLine: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const m = frameHeaderRe.exec(lines[i] ?? "");
    if (m) {
      indices.push({ idx: i, frameId: Number(m[1]), headerLine: lines[i] ?? "" });
    }
  }

  if (indices.length === 0) return [];

  const blocks: Array<{ frameId: number; headerLine: string; block: string }> = [];
  for (let j = 0; j < indices.length; j++) {
    const start = indices[j]!.idx;
    const endExclusive = j + 1 < indices.length ? indices[j + 1]!.idx : lines.length;
    blocks.push({
      frameId: indices[j]!.frameId,
      headerLine: indices[j]!.headerLine,
      block: lines.slice(start, endExclusive).join("\n")
    });
  }
  return blocks;
}

function collectFrameMappingCommentErrors(original: string, updated: string): string[] {
  const errors: string[] = [];
  const orig = splitIntoFrameBlocks(original);
  const next = splitIntoFrameBlocks(updated);

  if (orig.length === 0) {
    errors.push("Original code has no '# Frame N:' markers to preserve.");
    return errors;
  }
  if (next.length !== orig.length) {
    let msg = `Frame marker count changed (original=${orig.length}, updated=${next.length}). You MUST include all ${orig.length} markers precisely as they appeared in the original code.`;
    if (next.length === 0) {
      msg += "\n[HINT] You omitted the '# Frame N: Title' comments. These are required to map code to storyboard frames.";
    }
    msg += `\nRequired markers: ${orig.map(o => o.headerLine).join(', ')}`;
    errors.push(msg);
    return errors;
  }

  for (let i = 0; i < orig.length; i++) {
    const a = orig[i]!;
    const b = next[i];
    if (!b) {
      errors.push(`Missing frame marker for frameId=${a.frameId}.`);
      continue;
    }
    if (a.frameId !== b.frameId) {
      errors.push(`Frame order/id changed at index=${i} (original frameId=${a.frameId}, updated frameId=${b.frameId}).`);
    }
    if (a.headerLine !== b.headerLine) {
      errors.push(`Frame mapping comment changed for frameId=${a.frameId}. Expected: "${a.headerLine}", Found: "${b.headerLine}"`);
    }
  }
  return errors;
}

function normalizeFrameHeaderLinesToOriginal(original: string, updated: string): string {
  // If the model slightly reformats "# Frame N: Title", restore the exact original header lines.
  const origBlocks = splitIntoFrameBlocks(original);
  if (origBlocks.length === 0) return updated;

  const origById = new Map<number, string>();
  for (const b of origBlocks) origById.set(b.frameId, b.headerLine);

  const lines = updated.split(/\r?\n/);
  const tolerantHeaderRe = /^\s*#\s*frame\s*#?\s*(\d+)\b.*$/i;
  for (let i = 0; i < lines.length; i++) {
    const m = tolerantHeaderRe.exec(lines[i] ?? "");
    if (!m) continue;
    const id = Number(m[1]);
    const exact = origById.get(id);
    if (exact) lines[i] = exact;
  }
  return lines.join("\n");
}

function collectUnauthorizedFrameChangeErrors(
  original: string,
  updated: string,
  critique: VideoCritiqueOutput
): string[] {
  const errors: string[] = [];
  const origBlocks = splitIntoFrameBlocks(original);
  const nextBlocks = splitIntoFrameBlocks(updated);

  if (origBlocks.length !== nextBlocks.length) return []; // covered by mapping check

  const critiqued = new Set<number>(critique.issues.map((i) => i.frameId));

  for (let i = 0; i < origBlocks.length; i++) {
    const a = origBlocks[i]!;
    const b = nextBlocks[i]!;
    if (!critiqued.has(a.frameId)) {
      if (a.block !== b.block) {
        errors.push(`Non-critiqued frameId=${a.frameId} was modified but only critiqued frames (${Array.from(critiqued).join(", ")}) should be changed.`);
      }
    }
  }
  return errors;
}

function collectMarkdownMarkerErrors(updated: string): string[] {
  const errors: string[] = [];
  const banned = ["```", "```python", "```py"];
  const hit = banned.find((b) => updated.includes(b));
  if (hit) {
    errors.push(`Updated code contains disallowed markdown marker: ${hit}`);
  }
  return errors;
}

function sumLiteralWaitSeconds(codeBlock: string): number {
  // Note: we only count literal numeric waits (deterministic + easy to validate).
  const re = /self\.wait\(\s*([0-9]+\.?[0-9]*(?:e[-+]?[0-9]+)?)\s*\)/g;
  let sum = 0;
  for (const m of codeBlock.matchAll(re)) {
    const s = Number(m[1]);
    if (!Number.isFinite(s)) continue;
    sum += s;
  }
  return sum;
}

function normalizeWaitLinesToOriginalByFrame(original: string, updated: string): string {
  const orig = splitIntoFrameBlocks(original);
  const next = splitIntoFrameBlocks(updated);
  if (orig.length === 0 || next.length === 0) return updated;
  if (orig.length !== next.length) return updated;
  for (let i = 0; i < orig.length; i++) {
    if (orig[i]!.frameId !== next[i]!.frameId) return updated;
  }

  // Build line ranges for the UPDATED code so we can surgically replace only inside each frame block.
  const updatedLines = updated.split(/\r?\n/);
  const frameHeaderRe = /^\s*#\s*Frame\s+(\d+)\s*:?\s*(.*)$/i;
  const indices: Array<{ idx: number; frameId: number }> = [];
  for (let i = 0; i < updatedLines.length; i++) {
    const m = frameHeaderRe.exec(updatedLines[i] ?? "");
    if (m) indices.push({ idx: i, frameId: Number(m[1]) });
  }
  if (indices.length !== next.length) return updated;

  function normalizeBlockWaitLines(origBlock: string, updBlock: string): string {
    const waitLineRe = /^\s*self\.wait\(\s*[0-9]+(?:\.[0-9]+)?\s*\).*$/;
    const anyWaitRe = /self\.wait\(\s*[0-9]+(?:\.[0-9]+)?\s*\)/g;

    const origLines = origBlock.split(/\r?\n/);
    const origWaitLines = origLines.filter((l) => waitLineRe.test(l));

    // If original had no explicit wait lines (as separate lines), we can't reliably "heal" 
    // by swapping lines. We return as is.
    if (origWaitLines.length === 0) return updBlock;

    const updLines = updBlock.split(/\r?\n/);
    const updWaitIdxs: number[] = [];
    for (let i = 0; i < updLines.length; i++) {
      // If the line is ONLY a wait call, it's a candidate for removal/replacement.
      if (waitLineRe.test(updLines[i] ?? "")) {
        updWaitIdxs.push(i);
      }
    }

    // Surgical removal:
    // 1. Remove all lines that are just "self.wait(...)"
    let withoutUpdWaits = updLines.filter((_, i) => !updWaitIdxs.includes(i));

    // 2. ALSO strip any inline wait calls the model might have sneaked in on other lines
    //    (to prevent the duration from drifting if the model did `self.play(...); self.wait(...)`)
    withoutUpdWaits = withoutUpdWaits.map(line => line.replace(anyWaitRe, ""));

    // Choose insertion point:
    // - Prefer where the first wait line was in the updated version.
    // - Else, insert just before the last FadeOut play or near the end.
    let insertAt = 0;
    if (updWaitIdxs.length > 0) {
      insertAt = updWaitIdxs[0]!;
    } else {
      const fadeOutIdx = withoutUpdWaits.findIndex((l) => /self\.play\(.+FadeOut\(/.test(l));
      insertAt = fadeOutIdx >= 0 ? fadeOutIdx : Math.max(0, withoutUpdWaits.length - 1);
    }

    // Preserve indentation by reusing indentation from the first original wait line.
    const indent = (origWaitLines[0]?.match(/^\s*/)?.[0] ?? "        ");
    const normalizedWaits = origWaitLines.map((l) => indent + l.trimStart());

    withoutUpdWaits.splice(insertAt, 0, ...normalizedWaits);
    return withoutUpdWaits.join("\n");
  }

  // Replace each updated frame block with a normalized-waits version.
  // Do this from the bottom up so line indices stay valid.
  for (let j = indices.length - 1; j >= 0; j--) {
    const start = indices[j]!.idx;
    const endExclusive = j + 1 < indices.length ? indices[j + 1]!.idx : updatedLines.length;
    const updBlock = updatedLines.slice(start, endExclusive).join("\n");
    const origBlock = orig[j]!.block;
    const normalized = normalizeBlockWaitLines(origBlock, updBlock);
    const normalizedLines = normalized.split(/\r?\n/);
    updatedLines.splice(start, endExclusive - start, ...normalizedLines);
  }

  return updatedLines.join("\n");
}


function restoreNonCritiquedFrames(
  original: string,
  updated: string,
  critique: VideoCritiqueOutput
): string {
  const origBlocks = splitIntoFrameBlocks(original);
  const nextBlocks = splitIntoFrameBlocks(updated);

  // If the frame count changed, we can't safely do surgery
  if (origBlocks.length === 0 || nextBlocks.length === 0 || origBlocks.length !== nextBlocks.length) {
    return updated;
  }

  const critiqued = new Set<number>(critique.issues.map((i) => i.frameId));
  const finalBlocks: string[] = [];

  for (let i = 0; i < origBlocks.length; i++) {
    const a = origBlocks[i]!;
    const b = nextBlocks[i]!;
    if (critiqued.has(a.frameId)) {
      finalBlocks.push(b.block);
    } else {
      // Revert to original block for non-critiqued frames
      finalBlocks.push(a.block);
    }
  }

  // Preserve the parts before the first frame and after the last frame
  const firstOrigIdx = original.indexOf(origBlocks[0]!.headerLine);
  if (firstOrigIdx < 0) return updated; // fallback
  const prefix = original.slice(0, firstOrigIdx);

  // We join blocks with \n, but splitIntoFrameBlocks might have handled trailing newlines differently.
  // The most robust way is to just join them and rely on the fact that each block ends with its own original \n or EOF.
  return prefix + finalBlocks.join("\n");
}

function collectWaitDurationErrors(original: string, updated: string): string[] {
  const errors: string[] = [];
  const origBlocks = splitIntoFrameBlocks(original);
  const nextBlocks = splitIntoFrameBlocks(updated);

  if (origBlocks.length === 0 || nextBlocks.length === 0) return [];
  if (origBlocks.length !== nextBlocks.length) return [];

  const EPS = 1e-6;
  for (let i = 0; i < origBlocks.length; i++) {
    const a = origBlocks[i]!;
    const b = nextBlocks[i]!;
    const aSum = sumLiteralWaitSeconds(a.block);
    const bSum = sumLiteralWaitSeconds(b.block);

    if (Math.abs(aSum - bSum) > EPS) {
      errors.push(`Total self.wait(...) seconds changed for frameId=${a.frameId} (original=${aSum}, updated=${bSum}).`);
    }
  }
  return errors;
}

function validateSafety(original: string, updated: string, critique: VideoCritiqueOutput): string[] {
  const allErrors: string[] = [];
  allErrors.push(...collectMarkdownMarkerErrors(updated));
  allErrors.push(...collectFrameMappingCommentErrors(original, updated));
  allErrors.push(...collectWaitDurationErrors(original, updated));
  allErrors.push(...collectUnauthorizedFrameChangeErrors(original, updated, critique));
  return allErrors;
}

function buildIterationFeedback(errors: string[], originalCode: string): string {
  const origBlocks = splitIntoFrameBlocks(originalCode);
  const headerList = origBlocks.map(b => b.headerLine).join('\n');

  return `
PREVIOUS ATTEMPT FAILED SAFETY VALIDATION:

${errors.map((e, i) => `${i + 1}. ${e}`).join("\n")}

CRITICAL REQUIREMENTS FOR THE FIX:
1. You MUST return the ENTIRE Python script in the 'updatedCode' field, not just bits.
2. You MUST preserve the exact '# Frame N:' header lines for ALL frames. 
3. Copy-paste these exact lines back into your 'updatedCode':
${headerList}

4. For frames with NO critique issues, the code block between these markers MUST be byte-for-byte identical to the original.
5. Do NOT use markdown code fences in the JSON strings.
6. Use single quotes for Python strings: Text('Like this')

If you previously failed validation, LOOK AT THE ERRORS above and fix them specifically. 
If you missed frame markers, ENSURE you include them exactly as listed in step 3.

YOU MUST INCLUDE THE COMMENTS # Frame 1:, # Frame 2:, ETC. OR THE CODE WILL BE REJECTED.
If you changed durations, RESTORE the original self.wait(...) values exactly.
`;
}

export function generateUnifiedDiff(originalCode: string, updatedCode: string): string {
  return createTwoFilesPatch(
    "original.py",
    "updated.py",
    originalCode,
    updatedCode,
    undefined,
    undefined,
    { context: 3 }
  );
}

/**
 * Phase 6: Iteration Engine (Claude)
 *
 * Produces updated code + changeLog, and performs safety validation before optional overwrite.
 */
export async function runIterationEngine(
  rawInput: unknown,
  options: IterationOptions = {}
): Promise<IterationOutput & { diff?: string }> {
  const input = IterationInputSchema.parse(rawInput);

  const promptTemplatePath = options.promptTemplatePath ?? defaultPromptPath();

  const template = await loadPromptTemplate(promptTemplatePath);
  const prompt = fillTemplate(template, input);

  const maxRetries = options.maxRetries ?? 3;
  let currentPrompt = prompt;
  let lastErrors: string[] = [];
  let safeOut: IterationOutput | null = null;
  let lastException: unknown = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    console.log(`[IterationEngine] Attempt ${attempt}/${maxRetries}...`);
    try {
      // Structured output: Claude returns JSON matching IterationOutputSchema.
      const out = await generateJson({
        prompt: currentPrompt,
        schema: IterationOutputSchema,
        model: options.model,
        task: "iteration",
        label: `iteration-${attempt}`
      });
      console.log(`[IterationEngine] Received ${out.updatedCode.length} chars of code, ${out.changeLog.length} change(s).`);

      const normalizedUpdatedCode = prepareScriptForRender(
        normalizeWaitLinesToOriginalByFrame(
          input.originalManimCode,
          normalizeFrameHeaderLinesToOriginal(input.originalManimCode, out.updatedCode)
        )
      );

      // Surgery: Force non-critiqued frames back to their original state
      const surgicallyHealedCode = restoreNonCritiquedFrames(
        input.originalManimCode,
        normalizedUpdatedCode,
        input.critique
      );

      const candidate: IterationOutput = { ...out, updatedCode: surgicallyHealedCode };

      // Safety validation
      const errors = validateSafety(input.originalManimCode, candidate.updatedCode, input.critique);

      if (errors.length === 0) {
        console.log(`[IterationEngine] ✓ Safety validation passed on attempt ${attempt}`);
        safeOut = candidate;
        break;
      }

      lastErrors = errors;
      console.warn(`[IterationEngine] Attempt ${attempt} failed safety validation with ${errors.length} error(s):`);
      errors.forEach((e, i) => console.warn(`  ${i + 1}. ${e}`));

      // LOG THE FULL FAULTY CODE FOR DEBUGGING IF NEEDED (commented out by default or use a debug flag)
      // console.debug("[IterationEngine] Faulty code snippet:", candidate.updatedCode.slice(0, 500));

      if (attempt < maxRetries) {
        const feedback = buildIterationFeedback(errors, input.originalManimCode);
        currentPrompt = currentPrompt + "\n\n" + feedback; // Use currentPrompt to accumulate feedback or reset? 
        // Resetting to prompt + feedback is usually better to avoid context bloat if prompt is large.
        currentPrompt = prompt + "\n\n" + feedback;
      }
    } catch (e) {
      lastException = e;
      console.warn(`[IterationEngine] Attempt ${attempt} crashed/failed:`, e instanceof Error ? e.message : e);

      if (attempt < maxRetries) {
        let feedback = "\n\nPREVIOUS ATTEMPT FAILED WITH ERROR: " + (e instanceof Error ? e.message : String(e));
        if (e instanceof SyntaxError || e instanceof z.ZodError) {
          feedback += "\n\nPlease ensure you return a VALID JSON object matching the requested schema.";
        }
        currentPrompt = prompt + feedback;
      }
    }
  }

  if (!safeOut) {
    if (lastErrors.length > 0) {
      throw new Error(`ITERATION_SAFETY_FAILED after ${maxRetries} attempts:\n${lastErrors.join("\n")}`);
    }
    throw (lastException ?? new Error("ITERATION_FAILED after all retry attempts."));
  }

  if (options.outputPath) {
    await writeFile(options.outputPath, safeOut.updatedCode, "utf-8");
  }

  const diff = options.includeDiff
    ? generateUnifiedDiff(input.originalManimCode, safeOut.updatedCode)
    : undefined;

  return { ...safeOut, ...(diff ? { diff } : {}) };
}

