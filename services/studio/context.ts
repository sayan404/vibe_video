import { readFileSync } from "node:fs";
import { readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { CurriculumSchema, curriculumContext, curriculumTitle } from "../curriculum/curriculum.js";
import { summarizeUsage, withUsageScope } from "../llm/usage.js";
import { LANGUAGES, languageInstruction, type Language } from "../voice/language.js";
import { BudgetExceededError } from "../orchestrator/errors.js";
import type { ClaimedNode } from "../orchestrator/store.js";
import { hostPath, runInSandboxOrThrow } from "../sandbox/runner.js";
import { getRunRow } from "./db.js";
import { runDirOf } from "./paths.js";
import { estimateStepUsd, type StepRoute } from "./registry.js";
import type { Brief } from "./schemas.js";

/** What the user asks for when starting a planned run. */
export const PlannedRunInputSchema = z
  .object({
    request: z.string().trim().min(3).max(2000),
    seconds: z.number().int().min(30).max(300),
    curriculum: CurriculumSchema,
    /** Spoken narration (text to speech). Off: captions only, timed by word count. */
    voice: z.boolean().default(true),
    /** Narration, captions and on-screen text (formulas stay standard notation). */
    language: z.enum(LANGUAGES).default("en"),
    /** Test runs answered by the fake AI (services/studio/fakeLlm.ts); real workers refuse them. */
    fakeAi: z.boolean().optional(),
  })
  .strict();
export type PlannedRunInput = z.infer<typeof PlannedRunInputSchema>;

export interface RunContext {
  runId: string;
  input: PlannedRunInput;
  brief: Brief | null;
  /** Curriculum context plus the language rule (every prompt that writes text gets it). */
  curriculumText: string;
  curriculumLabel: string;
  language: Language;
  supervisorCalls: number;
  planVersion: number | null;
}

export async function loadRunContext(runId: string): Promise<RunContext> {
  const row = await getRunRow(runId);
  const input = PlannedRunInputSchema.parse(row.input);
  return {
    runId,
    input,
    brief: row.brief,
    curriculumText: [curriculumContext(input.curriculum), languageInstruction(input.language)].filter(Boolean).join("\n\n"),
    curriculumLabel: curriculumTitle(input.curriculum),
    language: input.language,
    supervisorCalls: row.supervisor_calls,
    planVersion: row.plan_version,
  };
}

// ---- budget ---------------------------------------------------------------------------

export function runBudgetUsd(): number {
  const n = Number(process.env.VV_RUN_MAX_USD);
  return Number.isFinite(n) && n > 0 ? n : 10;
}

export async function spentUsd(runId: string): Promise<number> {
  return (await summarizeUsage(runDirOf(runId))).usd;
}

export async function budgetLeftUsd(runId: string): Promise<number> {
  return Math.max(0, runBudgetUsd() - (await spentUsd(runId)));
}

/** Refuses a step whose expected cost does not fit in what is left of the run's cap. */
export async function enforceBudget(runId: string, route: StepRoute, mode?: string): Promise<void> {
  const spent = await spentUsd(runId);
  const cap = runBudgetUsd();
  const estimateUsd = estimateStepUsd(route, mode);
  if (estimateUsd === 0) return;
  if (spent >= cap) throw new BudgetExceededError(spent, cap);
  if (spent + estimateUsd > cap) throw new BudgetExceededError(spent, cap, { step: route, estimateUsd });
}

/** Whether a step's expected cost still fits (for optional steps that are skipped otherwise). */
export async function estimateFits(runId: string, route: StepRoute, mode?: string): Promise<boolean> {
  return (await spentUsd(runId)) + estimateStepUsd(route, mode) <= runBudgetUsd();
}

/** Runs a step with its AI / TTS usage recorded under the run, tagged with the step id. */
export function inStep<T>(node: ClaimedNode, fn: () => Promise<T>): Promise<T> {
  return withUsageScope({ runDir: runDirOf(node.runId), phase: node.nodeId }, fn);
}

// ---- prompts --------------------------------------------------------------------------

const PROMPTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "prompts");
const promptCache = new Map<string, string>();

/** Fills {{key}} placeholders of services/studio/prompts/<name>.txt. */
export function fillPrompt(name: string, vars: Record<string, string | number>): string {
  let tpl = promptCache.get(name);
  if (tpl === undefined) {
    tpl = readFileSync(path.join(PROMPTS_DIR, `${name}.txt`), "utf-8").replace(/\r\n/g, "\n");
    promptCache.set(name, tpl);
  }
  return tpl.replace(/\{\{(\w+)\}\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

/** Python source from a model answer (drops markdown fences if any). */
export function extractPython(text: string): string {
  const fenced = /```(?:python|py)?\s*\n([\s\S]*?)```/.exec(text);
  return `${(fenced ? fenced[1]! : text).trim()}\n`;
}

/** Code with line numbers, for fix prompts. */
export function numbered(code: string): string {
  return code.split("\n").map((l, i) => `${String(i + 1).padStart(3)}| ${l}`).join("\n");
}

// ---- media ----------------------------------------------------------------------------

export async function exists(p: string): Promise<boolean> {
  return await stat(p).then(() => true, () => false);
}

export async function findFile(dir: string, name: string): Promise<string | null> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory()) {
      const found = await findFile(p, name);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Gives a silent scene clip its sound: the narration (padded with silence to the
 * clip's length), or a silent track, so every clip has the same streams for joining.
 */
export async function muxSceneAudio(runId: string, clip: string, audio: string | null, out: string): Promise<void> {
  const args = audio
    ? ["-y", "-i", hostPath(clip), "-i", hostPath(audio), "-filter_complex", "[1:a]aresample=48000,apad[a]",
       "-map", "0:v:0", "-map", "[a]"]
    : ["-y", "-i", hostPath(clip), "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
       "-map", "0:v:0", "-map", "1:a:0"];
  await runInSandboxOrThrow({
    tool: "ffmpeg",
    label: "scene-audio",
    workDir: runDirOf(runId),
    timeoutMs: 5 * 60 * 1000,
    args: [...args, "-c:v", "copy", "-c:a", "aac", "-ac", "2", "-ar", "48000", "-shortest", hostPath(out)],
  });
}

/** Joins scene clips (same codec settings) into one video. */
export async function concatClips(runId: string, workDir: string, clips: string[], out: string): Promise<void> {
  const list = path.join(workDir, "clips.txt");
  // Paths relative to the list file's folder work both locally and in the sandbox.
  const lines = clips.map((c) => `file '${path.relative(workDir, c).replaceAll("\\", "/").replaceAll("'", "'\\''")}'`);
  await writeFile(list, `${lines.join("\n")}\n`, "utf-8");
  await runInSandboxOrThrow({
    tool: "ffmpeg",
    label: "concat-scenes",
    workDir: runDirOf(runId),
    timeoutMs: 10 * 60 * 1000,
    args: ["-y", "-f", "concat", "-safe", "0", "-i", hostPath(list), "-c", "copy", "-movflags", "+faststart", hostPath(out)],
  });
}
