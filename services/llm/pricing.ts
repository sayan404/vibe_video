/**
 * Claude price table (USD per million tokens) and per-call cost calculation.
 *
 * Cache writes cost 1.25x the input price (5-minute TTL) or 2x (1-hour TTL);
 * cache reads cost the listed cacheRead price. Update this table when Anthropic
 * pricing changes; unknown models are priced as Opus 5.5 and flagged.
 */

export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
}

const PRICES: Record<string, ModelPrice> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  // Possible server-side fallback models (billed at their own rates).
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5 },
  // Haiku 5.5 is tiered by prompt size; see priceFor().
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
};

const HAIKU_LONG_PROMPT: ModelPrice = { input: 0.5, output: 2.5, cacheRead: 0.05 };
const HAIKU_TIER_LIMIT = 100_000;
const FALLBACK_PRICE_MODEL = "claude-opus-5-5";

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
}

/** Strips a date suffix such as "-20261101" so snapshot ids match their alias. */
function baseModelId(model: string): string {
  return model.replace(/-\d{8}$/, "");
}

export function priceFor(model: string, promptTokens: number): { price: ModelPrice; known: boolean } {
  const id = baseModelId(model);
  if (id === "claude-haiku-5-5" && promptTokens > HAIKU_TIER_LIMIT) {
    return { price: HAIKU_LONG_PROMPT, known: true };
  }
  const price = PRICES[id];
  if (price) return { price, known: true };
  return { price: PRICES[FALLBACK_PRICE_MODEL], known: false };
}

export function costUsd(model: string, t: TokenCounts): { usd: number; knownPrice: boolean } {
  const promptTokens = t.inputTokens + t.cacheReadTokens + t.cacheWrite5mTokens + t.cacheWrite1hTokens;
  const { price, known } = priceFor(model, promptTokens);
  const usd =
    (t.inputTokens * price.input +
      t.outputTokens * price.output +
      t.cacheReadTokens * price.cacheRead +
      t.cacheWrite5mTokens * price.input * 1.25 +
      t.cacheWrite1hTokens * price.input * 2) /
    1_000_000;
  return { usd, knownPrice: known };
}
