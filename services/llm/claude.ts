import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";
import { recordLlmUsage } from "./usage.js";

/**
 * Shared Claude client for every LLM phase of the pipeline.
 *
 * Credentials: ANTHROPIC_API_KEY, or a profile from `ant auth login` (the SDK
 * resolves both).
 *
 * Each phase is a "task" with its own model + effort (TASK_DEFAULTS below).
 *
 * All requests stream (long code generations would otherwise risk HTTP timeouts),
 * use adaptive thinking and, where the model supports it, opt into server-side
 * refusal fallbacks so a classifier decline is retried on a fallback model in the
 * same call. Every call's token usage and cost is metered (see usage.ts).
 */

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export type ClaudeTask =
  | "research"
  | "storyboard"
  | "snippet"
  | "codegen"
  | "repair"
  | "critique"
  | "iteration"
  | "refinement"
  // Planned runs (milestone 5)
  | "intake"
  | "plan"
  | "scene"
  | "fix"
  | "fix_expert"
  | "qa"
  | "supervisor"
  | "planedit";

/**
 * Model per task. Only the "main brain" uses the expensive model; everything else
 * runs on cheaper models that are strong enough for the job.
 * Prices per MTok (in/out): Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50.
 * - codegen: writes the whole Manim script the video depends on -> Opus 5.5.
 * - repair / refinement / iteration: focused edits to existing code -> Sonnet 5.5
 *   (near-Opus coding at half the price).
 * - critique / research / storyboard: judgment and planning -> Sonnet 5.5.
 * - snippet: many small helper calls used only as context -> Haiku 5.5.
 *
 * Override per task with VV_CLAUDE_MODEL_<TASK> / VV_CLAUDE_EFFORT_<TASK>
 * (e.g. VV_CLAUDE_MODEL_REPAIR=claude-opus-5-5), or for every task with
 * VV_CLAUDE_MODEL / VV_CLAUDE_EFFORT.
 */
export const TASK_DEFAULTS: Record<ClaudeTask, { model: string; effort: Effort }> = {
  codegen: { model: "claude-opus-5-5", effort: "high" },
  repair: { model: "claude-sonnet-5-5", effort: "high" },
  refinement: { model: "claude-sonnet-5-5", effort: "high" },
  iteration: { model: "claude-sonnet-5-5", effort: "high" },
  critique: { model: "claude-sonnet-5-5", effort: "medium" },
  research: { model: "claude-sonnet-5-5", effort: "medium" },
  storyboard: { model: "claude-sonnet-5-5", effort: "medium" },
  snippet: { model: "claude-haiku-5-5", effort: "high" },
  // Planned runs: Opus plans the video and makes the last-resort fix; Sonnet writes
  // and fixes each scene, checks frames and supervises; Haiku reads the request.
  // VV_CLAUDE_MODEL_SCENE=claude-opus-5-5 switches scene code to Opus.
  intake: { model: "claude-haiku-5-5", effort: "medium" },
  plan: { model: "claude-opus-5-5", effort: "high" },
  scene: { model: "claude-sonnet-5-5", effort: "high" },
  fix: { model: "claude-sonnet-5-5", effort: "high" },
  fix_expert: { model: "claude-opus-5-5", effort: "high" },
  qa: { model: "claude-sonnet-5-5", effort: "medium" },
  supervisor: { model: "claude-sonnet-5-5", effort: "medium" },
  planedit: { model: "claude-sonnet-5-5", effort: "medium" },
};

/**
 * Test hook: when set, every request is answered by this function instead of the
 * API (no cost, nothing metered). Used by the no-AI end-to-end test of planned runs.
 */
export type FakeLlm = (req: ClaudeRequest & { schema?: z.ZodType }) => Promise<unknown>;

export function setFakeLlm(fake: FakeLlm | null): void {
  (globalThis as { __vvFakeLlm?: FakeLlm | null }).__vvFakeLlm = fake;
}

export function fakeLlmActive(): boolean {
  return fakeLlm() !== null;
}

function fakeLlm(): FakeLlm | null {
  return (globalThis as { __vvFakeLlm?: FakeLlm | null }).__vvFakeLlm ?? null;
}

export type ImageMediaType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface ClaudeImage {
  mediaType: ImageMediaType;
  /** Base64 data, no data: prefix. */
  data: string;
  /** Optional caption placed just before the image (e.g. "Frame 3 at 12.5s"). */
  label?: string;
}

export interface ClaudeRequest {
  /** Which pipeline task this is; picks the default model and effort. */
  task: ClaudeTask;
  /** Per-request instructions. May be empty when cachedPrefix carries the whole prompt. */
  prompt: string;
  /**
   * Large text that repeats unchanged across calls (e.g. the same codegen context
   * resent on a retry). Sent first with a cache breakpoint, so repeats are billed at
   * the cache-read price. Must be byte-identical between calls to hit the cache, and
   * at least ~512 tokens to be cached at all.
   */
  cachedPrefix?: string;
  /**
   * Shared reference text (e.g. the scene authoring guide) sent as the system prompt
   * with its own cache breakpoint, ahead of everything else. Identical across runs,
   * so calls to the same model share one cache entry.
   */
  cachedSystem?: string;
  system?: string;
  images?: ClaudeImage[];
  /** Explicit model, overriding the task default and env vars. */
  model?: string;
  /** Explicit effort, overriding the task default and env vars. */
  effort?: Effort;
  maxTokens?: number;
  /** Tag used in log lines (defaults to the task name). */
  label?: string;
}

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

let cachedClient: Anthropic | null = null;

function client(): Anthropic {
  cachedClient ??= new Anthropic();
  return cachedClient;
}

function envFor(prefix: string, task: ClaudeTask): string | undefined {
  return process.env[`${prefix}_${task.toUpperCase()}`] || process.env[prefix] || undefined;
}

/** Fable / Mythos models are not used by this project (cost decision). */
const BLOCKED_MODEL_RE = /fable|mythos/i;
const BLOCKED_MODEL_REPLACEMENT = "claude-opus-5-5";

/** Precedence: explicit option > VV_CLAUDE_MODEL_<TASK> > VV_CLAUDE_MODEL > task default. */
export function resolveModel(task: ClaudeTask, override?: string): string {
  const model = override ?? envFor("VV_CLAUDE_MODEL", task) ?? TASK_DEFAULTS[task].model;
  if (BLOCKED_MODEL_RE.test(model)) {
    console.warn(`[Claude:${task}] Model ${model} is not allowed; using ${BLOCKED_MODEL_REPLACEMENT} instead.`);
    return BLOCKED_MODEL_REPLACEMENT;
  }
  return model;
}

/** Precedence: explicit option > VV_CLAUDE_EFFORT_<TASK> > VV_CLAUDE_EFFORT > task default. */
export function resolveEffort(task: ClaudeTask, override?: Effort): Effort {
  return override ?? (envFor("VV_CLAUDE_EFFORT", task) as Effort | undefined) ?? TASK_DEFAULTS[task].effort;
}

function buildContent(req: ClaudeRequest): Anthropic.Beta.BetaContentBlockParam[] {
  const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
  if (req.cachedPrefix) {
    blocks.push({ type: "text", text: req.cachedPrefix, cache_control: { type: "ephemeral" } });
  }
  // Images first, then the instructions that refer to them.
  for (const img of req.images ?? []) {
    if (img.label) blocks.push({ type: "text", text: img.label });
    blocks.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } });
  }
  if (req.prompt.trim()) blocks.push({ type: "text", text: req.prompt });
  if (blocks.length === 0) throw new Error(`[Claude:${req.label ?? req.task}] Empty prompt.`);
  return blocks;
}

function systemParam(req: ClaudeRequest): { system?: Anthropic.Beta.BetaTextBlockParam[] | string } {
  if (!req.cachedSystem) return req.system ? { system: req.system } : {};
  const blocks: Anthropic.Beta.BetaTextBlockParam[] = [
    { type: "text", text: req.cachedSystem, cache_control: { type: "ephemeral" } },
  ];
  if (req.system) blocks.push({ type: "text", text: req.system });
  return { system: blocks };
}

// Haiku has no server-side refusal fallback; the other current models do.
function supportsFallbacks(model: string): boolean {
  return !model.includes("haiku");
}

function baseParams(req: ClaudeRequest) {
  const model = resolveModel(req.task, req.model);
  return {
    model,
    max_tokens: req.maxTokens ?? 64000,
    // "default" routes a declined request to a suitable fallback model by refusal category.
    ...(supportsFallbacks(model) ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
    thinking: { type: "adaptive" as const },
    ...systemParam(req),
    messages: [{ role: "user" as const, content: buildContent(req) }],
    output_config: { effort: resolveEffort(req.task, req.effort) },
  };
}

function assertUsable(message: Anthropic.Beta.BetaMessage, label: string): void {
  if (message.stop_reason === "refusal") {
    const details = message.stop_details;
    throw new Error(
      `[Claude:${label}] Request declined (category: ${details?.category ?? "unknown"}). ${details?.explanation ?? ""}`.trim()
    );
  }
  if (message.stop_reason === "max_tokens") {
    throw new Error(`[Claude:${label}] Response hit max_tokens and was truncated.`);
  }
}

function textOf(message: Anthropic.Beta.BetaMessage): string {
  return message.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

type UsageLike = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  cache_creation: Anthropic.Beta.BetaCacheCreation | null;
};

function tokenCounts(u: UsageLike) {
  const write = u.cache_creation_input_tokens ?? 0;
  const write1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWrite5mTokens: Math.max(0, write - write1h),
    cacheWrite1hTokens: write1h,
  };
}

/**
 * Logs and meters a call. With server-side fallbacks, usage.iterations lists every
 * attempt (each billed at its own model's price); otherwise the top-level usage is
 * the whole call.
 */
async function meterUsage(label: string, message: Anthropic.Beta.BetaMessage): Promise<void> {
  const iterations = (message.usage.iterations ?? []).filter(
    (it): it is Anthropic.Beta.BetaMessageIterationUsage | Anthropic.Beta.BetaFallbackMessageIterationUsage =>
      it.type === "message" || it.type === "fallback_message"
  );
  const parts =
    iterations.length > 0
      ? iterations.map((it) => ({
          model: it.model ?? message.model,
          fallback: it.type === "fallback_message",
          counts: tokenCounts(it),
        }))
      : [{ model: message.model, fallback: false, counts: tokenCounts(message.usage) }];

  for (const part of parts) {
    const entry = await recordLlmUsage({ label, model: part.model, fallback: part.fallback, ...part.counts });
    console.log(
      `[Claude:${label}] model=${part.model}${part.fallback ? " (fallback)" : ""} in=${entry.inputTokens} ` +
        `out=${entry.outputTokens} cacheRead=${entry.cacheReadTokens} ` +
        `cacheWrite=${entry.cacheWrite5mTokens + entry.cacheWrite1hTokens} cost=$${entry.usd.toFixed(4)} ` +
        `stop=${message.stop_reason}`
    );
  }
}

/** Free-form text (e.g. Python source). Throws on refusal, truncation or empty output. */
export async function generateText(req: ClaudeRequest): Promise<string> {
  const label = req.label ?? req.task;
  const fake = fakeLlm();
  if (fake) return String(await fake(req));
  const stream = client().beta.messages.stream(baseParams(req));
  const message = await stream.finalMessage();
  await meterUsage(label, message);
  assertUsable(message, label);

  const text = textOf(message);
  if (!text) throw new Error(`[Claude:${label}] Empty response.`);
  return text;
}

/**
 * JSON constrained by structured outputs, then validated with the given Zod schema.
 * Keep schemas simple (objects, arrays, strings): unsupported constraints are
 * relaxed in the request schema but still enforced by the final Zod parse.
 */
export async function generateJson<S extends z.ZodType>(
  req: ClaudeRequest & { schema: S }
): Promise<z.infer<S>> {
  const label = req.label ?? req.task;
  const fake = fakeLlm();
  if (fake) return req.schema.parse(await fake(req));
  const params = baseParams(req);
  const stream = client().beta.messages.stream({
    ...params,
    output_config: { ...params.output_config, format: betaZodOutputFormat(req.schema) },
  });
  const message = await stream.finalMessage();
  await meterUsage(label, message);
  assertUsable(message, label);

  const raw = message.parsed_output ?? JSON.parse(textOf(message));
  return req.schema.parse(raw);
}
