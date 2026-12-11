/** Errors shared by the API, the engine and the pipeline, and how failures are retried. */

export class RunNotFoundError extends Error {
  constructor(runId: string) {
    super(`Run not found: ${runId}`);
    this.name = "RunNotFoundError";
  }
}

export class RunBusyError extends Error {
  constructor(runId: string) {
    super(`Run ${runId} is already being processed.`);
    this.name = "RunBusyError";
  }
}

/** A step failed for good; the message is the step's last error. */
export class StepFailedError extends Error {
  constructor(nodeId: string, message: string) {
    super(message || `${nodeId} failed`);
    this.name = "StepFailedError";
  }
}

export class BudgetExceededError extends Error {
  constructor(spentUsd: number, capUsd: number, next?: { step: string; estimateUsd: number }) {
    super(
      next
        ? `Run budget too low for ${next.step}: spent $${spentUsd.toFixed(2)} of the $${capUsd.toFixed(2)} cap (VV_RUN_MAX_USD) and the step needs about $${next.estimateUsd.toFixed(2)}.`
        : `Run budget exhausted: spent $${spentUsd.toFixed(2)} of the $${capUsd.toFixed(2)} cap (VV_RUN_MAX_USD).`
    );
    this.name = "BudgetExceededError";
  }
}

/**
 * - transient: network, rate limits, 5xx / overloaded API. Retried with backoff.
 * - render_timeout: a render ran out of time. Retried once.
 * - budget: the run hit its cost cap. Not retried.
 * - permanent: anything else (bad output after the step's own repair loop, missing
 *   inputs, bugs). Not retried.
 */
export type ErrorClass = "transient" | "render_timeout" | "budget" | "permanent";

const TRANSIENT_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);
const TRANSIENT_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);
const TRANSIENT_TEXT =
  /(rate.?limit|overloaded|temporarily unavailable|service unavailable|RESOURCE_EXHAUSTED|\bUNAVAILABLE\b|DEADLINE_EXCEEDED|fetch failed|socket hang up|network error|connection (error|reset|closed)|\b(status|http|code)\W{0,3}(429|500|502|503|504|529)\b)/i;

export function classifyError(err: unknown): ErrorClass {
  if (err instanceof BudgetExceededError) return "budget";
  const e = err as { status?: unknown; code?: unknown; name?: unknown; message?: unknown; cause?: unknown } | null;
  const message = typeof e?.message === "string" ? e.message : String(err);
  if (/MANIM_RENDER_TIMEOUT/.test(message)) return "render_timeout";
  if (typeof e?.status === "number" && TRANSIENT_STATUS.has(e.status)) return "transient";
  if (typeof e?.code === "string" && TRANSIENT_CODES.has(e.code)) return "transient";
  if (typeof e?.name === "string" && /Connection|Timeout|RateLimit|InternalServer|Overloaded/.test(e.name)) return "transient";
  if (TRANSIENT_TEXT.test(message)) return "transient";
  if (e?.cause && e.cause !== err) {
    const inner = classifyError(e.cause);
    if (inner === "transient") return inner;
  }
  return "permanent";
}

/** Whether another try is allowed, given tries so far (including the one that failed). */
export function shouldRetry(cls: ErrorClass, attempts: number, maxAttempts: number): boolean {
  if (cls === "transient") return attempts < maxAttempts;
  if (cls === "render_timeout") return attempts < Math.min(2, maxAttempts);
  return false;
}

/** Exponential backoff with jitter: ~5 s, 10 s, 20 s ... (for baseMs 5 s), capped at 5 min. */
export function backoffMs(attempts: number, baseMs = 5_000, random: () => number = Math.random): number {
  const base = Math.min(5 * 60_000, baseMs * 2 ** Math.max(0, attempts - 1));
  return Math.round(base * (0.5 + random() * 0.5));
}
