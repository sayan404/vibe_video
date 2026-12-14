import { AsyncLocalStorage } from "node:async_hooks";
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { costUsd, type TokenCounts } from "./pricing.js";

/**
 * Per-run AI cost metering.
 *
 * The pipeline wraps each phase in withUsageScope({ runDir, phase }); every Claude
 * call and TTS request made inside it (however deep) is appended to
 * <runDir>/usage.jsonl. summarizeUsage() turns that log into totals in USD, INR and
 * credits (1 credit = 1 INR, charged at VV_CREDIT_MARKUP x cost).
 *
 * Calls made outside a scope (scripts, tests) are only logged to the console.
 */

export interface UsageScope {
  runDir: string;
  phase: string;
}

export interface LlmUsageEntry extends TokenCounts {
  kind: "llm";
  at: string;
  phase: string;
  label: string;
  model: string;
  /** True when a server-side fallback model served this attempt. */
  fallback: boolean;
  usd: number;
  knownPrice: boolean;
}

export interface TtsUsageEntry {
  kind: "tts";
  at: string;
  phase: string;
  provider: string;
  model: string;
  characters: number;
  usd: number;
}

export type UsageEntry = LlmUsageEntry | TtsUsageEntry;

const scopeStore = new AsyncLocalStorage<UsageScope>();
const USAGE_FILE = "usage.jsonl";

export function withUsageScope<T>(scope: UsageScope, fn: () => Promise<T>): Promise<T> {
  return scopeStore.run(scope, fn);
}

function numberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** USD -> INR rate used for INR and credit figures. Set VV_USD_INR to the current rate. */
export function usdToInrRate(): number {
  return numberEnv("VV_USD_INR", 90);
}

/** Credits charged per INR of AI cost (decision 2026-12-15: 5x). */
export function creditMarkup(): number {
  return numberEnv("VV_CREDIT_MARKUP", 5);
}

/** TTS price in USD per 1,000 characters. Check the provider's current price list. */
function ttsUsdPer1kChars(): number {
  return numberEnv("VV_TTS_USD_PER_1K_CHARS", 0.03);
}

async function append(entry: UsageEntry): Promise<void> {
  const scope = scopeStore.getStore();
  if (!scope) return;
  try {
    await appendFile(path.join(scope.runDir, USAGE_FILE), JSON.stringify(entry) + "\n", "utf-8");
  } catch (err) {
    // Metering must never break generation.
    console.warn("[Usage] Could not write usage entry:", err);
  }
}

export async function recordLlmUsage(
  e: Omit<LlmUsageEntry, "kind" | "at" | "phase" | "usd" | "knownPrice">
): Promise<LlmUsageEntry> {
  const { usd, knownPrice } = costUsd(e.model, e);
  const entry: LlmUsageEntry = {
    kind: "llm",
    at: new Date().toISOString(),
    phase: scopeStore.getStore()?.phase ?? "(none)",
    ...e,
    usd,
    knownPrice,
  };
  if (!knownPrice) console.warn(`[Usage] No price for model ${e.model}; priced as Opus 5.5.`);
  await append(entry);
  return entry;
}

/** Text-to-speech cost: `usd` when the provider prices it, else VV_TTS_USD_PER_1K_CHARS. */
export async function recordTtsUsage(e: { provider: string; model: string; characters: number; usd?: number }): Promise<void> {
  const { usd, ...rest } = e;
  await append({
    kind: "tts",
    at: new Date().toISOString(),
    phase: scopeStore.getStore()?.phase ?? "(none)",
    ...rest,
    usd: usd ?? (e.characters / 1000) * ttsUsdPer1kChars(),
  });
}

/** Sarvam Bulbul price in INR per 1,000 characters (VV_SARVAM_INR_PER_1K_CHARS, default 3). */
export function sarvamUsd(characters: number): number {
  return (characters / 1000) * numberEnv("VV_SARVAM_INR_PER_1K_CHARS", 3) / usdToInrRate();
}

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  ttsCharacters: number;
  usd: number;
}

export interface UsageSummary extends UsageTotals {
  inr: number;
  /** What the run would cost the user: ceil(markup x INR cost), 1 credit = 1 INR. */
  credits: number;
  usdToInr: number;
  markup: number;
  byPhase: Record<string, UsageTotals>;
  byModel: Record<string, UsageTotals>;
  /** Share of prompt tokens served from cache (0..1). */
  cacheHitRate: number;
}

function emptyTotals(): UsageTotals {
  return { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, ttsCharacters: 0, usd: 0 };
}

function add(t: UsageTotals, e: UsageEntry): void {
  t.calls += 1;
  t.usd += e.usd;
  if (e.kind === "llm") {
    t.inputTokens += e.inputTokens;
    t.outputTokens += e.outputTokens;
    t.cacheReadTokens += e.cacheReadTokens;
    t.cacheWriteTokens += e.cacheWrite5mTokens + e.cacheWrite1hTokens;
  } else {
    t.ttsCharacters += e.characters;
  }
}

export async function readUsageEntries(runDir: string): Promise<UsageEntry[]> {
  let raw: string;
  try {
    raw = await readFile(path.join(runDir, USAGE_FILE), "utf-8");
  } catch {
    return [];
  }
  const entries: UsageEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as UsageEntry);
    } catch {
      // Skip a partially written last line.
    }
  }
  return entries;
}

export async function summarizeUsage(runDir: string): Promise<UsageSummary> {
  const entries = await readUsageEntries(runDir);
  const total = emptyTotals();
  const byPhase: Record<string, UsageTotals> = {};
  const byModel: Record<string, UsageTotals> = {};
  for (const e of entries) {
    add(total, e);
    add((byPhase[e.phase] ??= emptyTotals()), e);
    add((byModel[e.model] ??= emptyTotals()), e);
  }
  const rate = usdToInrRate();
  const markup = creditMarkup();
  const inr = total.usd * rate;
  const promptTokens = total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens;
  return {
    ...total,
    inr,
    credits: Math.ceil(inr * markup),
    usdToInr: rate,
    markup,
    byPhase,
    byModel,
    cacheHitRate: promptTokens > 0 ? total.cacheReadTokens / promptTokens : 0,
  };
}
