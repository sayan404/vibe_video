import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  DEFAULT_CASES,
  ESTIMATE_MARGIN_USD,
  EVAL_MAX_USD,
  EVAL_SET,
  VARIANTS,
  type EvalCase
} from "./evalSet.js";
import { estimateRunUsd } from "../pipeline/stepCost.js";

/**
 * npm run eval -- [--variant baseline|sonnet-codegen|no-snippets|sonnet-no-snippets]
 *                 [--cases id1,id2] [--max-usd 2] [--yes] [--list]
 *
 * Runs the curriculum eval set through the real pipeline and writes a report to
 * evals/results/. Every case calls Claude and costs real money, so without --yes it
 * only prints the plan and the estimated cost.
 *
 * Spending cap: the whole eval spends at most --max-usd (default and ceiling $2).
 * Each case gets the budget that is left minus a small margin, and a case starts only
 * if that covers the estimated cost of a whole video (so no money goes on a video that
 * cannot finish); otherwise it is skipped. Inside a run, a step starts only if its
 * estimated cost fits. Without --cases only two cases run (one Math, one Physics).
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const envFile = path.join(repoRoot, "apps", "web", ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const { values } = parseArgs({
  options: {
    variant: { type: "string", default: "baseline" },
    cases: { type: "string" },
    yes: { type: "boolean", default: false },
    list: { type: "boolean", default: false },
    "max-usd": { type: "string" },
  },
});

if (values.list) {
  for (const c of EVAL_SET) console.log(`${c.id.padEnd(22)} ${c.title}`);
  console.log("\nVariants:");
  for (const [k, v] of Object.entries(VARIANTS)) console.log(`${k.padEnd(22)} ${v.description}`);
  process.exit(0);
}

const variant = VARIANTS[values.variant!];
if (!variant) {
  console.error(`Unknown variant "${values.variant}". Use one of: ${Object.keys(VARIANTS).join(", ")}`);
  process.exit(2);
}
const wanted = values.cases?.split(",").map((s) => s.trim()).filter(Boolean);
const cases = wanted ? EVAL_SET.filter((c) => wanted.includes(c.id)) : EVAL_SET.filter((c) => DEFAULT_CASES.includes(c.id));
if (wanted && cases.length !== wanted.length) {
  console.error(`Unknown case id in --cases. Known: ${EVAL_SET.map((c) => c.id).join(", ")}`);
  process.exit(2);
}

const requestedCap = Number(values["max-usd"] ?? process.env.VV_EVAL_MAX_USD ?? EVAL_MAX_USD);
if (!Number.isFinite(requestedCap) || requestedCap <= 0) {
  console.error("--max-usd must be a positive number of dollars.");
  process.exit(2);
}
const capUsd = Math.min(requestedCap, EVAL_MAX_USD);
if (requestedCap > EVAL_MAX_USD) console.warn(`[Eval] Spending cap lowered to the $${EVAL_MAX_USD} ceiling.`);

// Variant settings (models, snippets) change the cost estimate, so apply them first.
Object.assign(process.env, variant.env);
const perCase = estimateRunUsd();
const estimate = cases.length * perCase;
console.log(`Eval: ${cases.length} case(s) [${cases.map((c) => c.id).join(", ")}], variant "${values.variant}" (${variant.description}).`);
console.log(`Estimated AI cost: about $${perCase.toFixed(2)} per video, $${estimate.toFixed(2)} in all. Hard cap for the whole eval: $${capUsd.toFixed(2)}; cases that no longer fit are skipped.`);
if (!values.yes) {
  console.log("Nothing was run. Add --yes to run it.");
  process.exit(0);
}

interface CaseResult {
  id: string;
  title: string;
  runId: string | null;
  status: "succeeded" | "failed" | "skipped";
  error?: string;
  wallSeconds: number;
  usd: number;
  inr: number;
  credits: number;
  cacheHitRate: number;
  costByPhase: Record<string, number>;
  targetSeconds: number;
  videoSeconds: number | null;
  durationErrorPct: number | null;
  staticShare: number | null;
  longestStillSeconds: number | null;
  layoutIssues: number | null;
  probeRounds: number;
  errorRepairs: number;
  qualityRepairs: number;
  narrationWords: number | null;
  narrationBudgetWords: number | null;
  video: string | null;
  checks: string[];
}

async function readJsonMaybe<T>(p: string | undefined): Promise<T | null> {
  if (!p) return null;
  try {
    return JSON.parse(await readFile(p, "utf-8")) as T;
  } catch {
    return null;
  }
}

function skipped(c: EvalCase, reason: string): CaseResult {
  return {
    id: c.id, title: c.title, runId: null, status: "skipped", error: reason, wallSeconds: 0,
    usd: 0, inr: 0, credits: 0, cacheHitRate: 0, costByPhase: {},
    targetSeconds: c.input.desiredDurationMinutes * 60, videoSeconds: null, durationErrorPct: null, staticShare: null,
    longestStillSeconds: null, layoutIssues: null, probeRounds: 0, errorRepairs: 0, qualityRepairs: 0,
    narrationWords: null, narrationBudgetWords: null, video: null, checks: c.checks,
  };
}

async function runCase(c: EvalCase): Promise<CaseResult> {
  const { createRun, startRunAll, loadRunState, getRunUsage } = await import("../pipeline/export.js");
  const { getRunWithNodes } = await import("../orchestrator/store.js");
  const started = Date.now();
  const targetSeconds = c.input.desiredDurationMinutes * 60;
  let runId: string | null = null;
  let error: string | undefined;

  try {
    const run = await createRun(c.input);
    runId = run.runId;
    console.log(`[Eval] ${c.id}: run ${runId}`);
    await startRunAll(runId);
    for (;;) {
      await new Promise((r) => setTimeout(r, 5000));
      const { run: row, nodes } = await getRunWithNodes(runId);
      if (row.status !== "active") {
        const failed = nodes.find((n) => n.status === "failed");
        if (failed) error = `${failed.node_id}: ${failed.last_error ?? "failed"}`;
        break;
      }
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  const result: CaseResult = {
    id: c.id, title: c.title, runId, status: error ? "failed" : "succeeded", error,
    wallSeconds: (Date.now() - started) / 1000,
    usd: 0, inr: 0, credits: 0, cacheHitRate: 0, costByPhase: {},
    targetSeconds, videoSeconds: null, durationErrorPct: null, staticShare: null, longestStillSeconds: null,
    layoutIssues: null, probeRounds: 0, errorRepairs: 0, qualityRepairs: 0,
    narrationWords: null, narrationBudgetWords: null, video: null, checks: c.checks,
  };
  if (!runId) return result;

  const usage = await getRunUsage(runId);
  Object.assign(result, {
    usd: usage.usd, inr: usage.inr, credits: usage.credits, cacheHitRate: usage.cacheHitRate,
    costByPhase: Object.fromEntries(Object.entries(usage.byPhase).map(([k, v]) => [k, Number(v.usd.toFixed(4))])),
  });
  const state = await loadRunState(runId);
  const a = state.artifacts;
  result.video = a.renderedVideoPath ?? null;
  const timeline = await readJsonMaybe<{ totalDuration: number; staticShare: number; longestStill?: { seconds: number }; issues: unknown[] }>(a.timelineJson);
  if (timeline) {
    result.videoSeconds = timeline.totalDuration;
    result.durationErrorPct = ((timeline.totalDuration - targetSeconds) / targetSeconds) * 100;
    result.staticShare = timeline.staticShare;
    result.longestStillSeconds = timeline.longestStill?.seconds ?? null;
    result.layoutIssues = timeline.issues.length;
  }
  const log = await readJsonMaybe<Array<{ step: string; kind?: string }>>(path.join(repoRoot, "runs", runId, "phase4.log.json"));
  if (log) {
    result.probeRounds = log.filter((s) => s.step === "probe").length;
    result.errorRepairs = log.filter((s) => s.step === "repair" && s.kind === "error").length;
    result.qualityRepairs = log.filter((s) => s.step === "repair" && s.kind === "quality").length;
  }
  const budget = await readJsonMaybe<{ totalWords: number; budgetWords: number }>(a.narrationBudgetJson);
  if (budget) {
    result.narrationWords = budget.totalWords;
    result.narrationBudgetWords = budget.budgetWords;
  }
  return result;
}

function pct(n: number | null): string {
  return n === null ? "-" : `${n.toFixed(0)}%`;
}

function markdown(results: CaseResult[], variantName: string): string {
  const ok = results.filter((r) => r.status === "succeeded");
  const ran = results.filter((r) => r.status !== "skipped");
  const total = results.reduce((s, r) => s + r.usd, 0);
  const rows = results.map((r) =>
    `| ${r.id} | ${r.status} | $${r.usd.toFixed(3)} | ${r.credits} | ${r.videoSeconds?.toFixed(0) ?? "-"} / ${r.targetSeconds} s | ${pct(r.durationErrorPct)} | ${pct(r.staticShare === null ? null : r.staticShare * 100)} | ${r.longestStillSeconds?.toFixed(1) ?? "-"} | ${r.layoutIssues ?? "-"} | ${r.errorRepairs}/${r.qualityRepairs} | ${(r.wallSeconds / 60).toFixed(1)} min |`
  );
  const checks = results.map((r) =>
    `### ${r.title}\n\nVideo: ${r.video ?? "(none)"}${r.error ? `\n\nError: ${r.error}` : ""}\n\n` +
    r.checks.map((c) => `- [ ] ${c}`).join("\n") + "\n- [ ] Readable: no overlaps, nothing cut off\n- [ ] Picture moves with the narration\n"
  );
  return [
    `# Eval: ${variantName} (${new Date().toISOString()})`,
    "",
    `${ok.length}/${results.length} succeeded. Total AI cost $${total.toFixed(3)}; mean per video $${(total / Math.max(1, ran.length)).toFixed(3)}. ${results.length - ran.length} skipped by the spending cap.`,
    "",
    "| case | status | cost | credits | length / target | length error | still | longest still (s) | layout issues | repairs (error/quality) | wall time |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    "## Reviewer checklist (fill in after watching each video)",
    "",
    ...checks,
  ].join("\n");
}

const { startPipelineWorker } = await import("../orchestrator/worker.js");
const { closePool } = await import("../db/pool.js");
const worker = await startPipelineWorker();

const results: CaseResult[] = [];
let spent = 0;
for (const c of cases) {
  const runCap = capUsd - spent - ESTIMATE_MARGIN_USD;
  if (runCap < perCase) {
    results.push(skipped(c, `spending cap: $${(capUsd - spent).toFixed(2)} of $${capUsd.toFixed(2)} left, a video needs about $${perCase.toFixed(2)}`));
    console.log(`[Eval] ${c.id}: skipped (cap reached, $${spent.toFixed(3)} spent)`);
    continue;
  }
  // A step starts only if the run's spend plus the step's estimate fits VV_RUN_MAX_USD.
  process.env.VV_RUN_MAX_USD = runCap.toFixed(3);
  const r = await runCase(c);
  results.push(r);
  spent += r.usd;
  console.log(`[Eval] ${c.id}: ${r.status}, $${r.usd.toFixed(3)} (total $${spent.toFixed(3)} of $${capUsd.toFixed(2)}), ${r.videoSeconds?.toFixed(0) ?? "?"}s video`);
}

await worker.stop(30_000);
await closePool();

const outDir = path.join(repoRoot, "evals", "results");
await mkdir(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const base = path.join(outDir, `${stamp}-${values.variant}`);
await writeFile(`${base}.json`, JSON.stringify({ variant: values.variant, env: variant.env, results }, null, 2), "utf-8");
await writeFile(`${base}.md`, markdown(results, values.variant!), "utf-8");
console.log(`[Eval] Report: ${base}.md`);
