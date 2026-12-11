/**
 * One real planned run from the command line (real Claude, TTS and renders): answers
 * questions with their first option, approves the plan if its estimate fits, waits for
 * the video and prints cost per step. Spends money: needs --yes.
 *
 *   npm run trial:studio -- --yes --request "Newton's second law with a cricket ball" \
 *     --board CBSE --class 9 --subject physics --seconds 60 --max-usd 1.2
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const envFile = path.join(repoRoot, "apps", "web", ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const { values } = parseArgs({
  options: {
    yes: { type: "boolean", default: false },
    request: { type: "string", default: "Newton's second law of motion, with a worked example" },
    board: { type: "string", default: "CBSE" },
    class: { type: "string", default: "9" },
    subject: { type: "string", default: "physics" },
    seconds: { type: "string", default: "60" },
    "max-usd": { type: "string", default: "1.2" },
    voice: { type: "boolean", default: true },
  },
});
const maxUsd = Number(values["max-usd"]);
if (!values.yes) {
  console.log(`This makes one real video (Claude + text to speech), capped at $${maxUsd.toFixed(2)}. Add --yes to run it.`);
  process.exit(2);
}
process.env.VV_RUN_MAX_USD = String(maxUsd);

const { PipelineWorker } = await import("../orchestrator/executor.js");
const { ensureDatabaseReady } = await import("../pipeline/export.js");
const { STUDIO_HANDLERS } = await import("./handlers.js");
const runs = await import("./runs.js");
const { readUsageEntries } = await import("../llm/usage.js");
const { closePool } = await import("../db/pool.js");
const { removeSessionSandbox } = await import("../sandbox/runner.js");

await ensureDatabaseReady();
const worker = new PipelineWorker({ handlers: STUDIO_HANDLERS, pollMs: 500, idlePollMs: 2000 });
worker.start();

type View = Awaited<ReturnType<typeof runs.getPlannedRunView>>;
async function waitFor(runId: string, stages: string[]): Promise<View> {
  let last = "";
  for (;;) {
    const v = await runs.getPlannedRunView(runId);
    const line = `${v.stage} $${v.usage.usd.toFixed(3)} ` + v.scenes.map((s) => `${s.sceneId}v${s.version}:${s.status}`).join(" ");
    if (line !== last) console.log(`[trial] ${new Date().toLocaleTimeString()} ${line}`);
    last = line;
    if (v.stage && stages.includes(v.stage)) return v;
    if (["FAILED", "CANCELLED", "DISCARDED"].includes(v.stage ?? "")) return v;
    await new Promise((r) => setTimeout(r, 3000));
  }
}

const started = Date.now();
let runId: string | null = null;
let code = 1;
try {
  runId = await runs.createPlannedRun({
    request: values.request,
    seconds: Number(values.seconds),
    curriculum: { board: values.board, classLevel: Number(values.class), subject: values.subject },
    voice: values.voice,
  });
  console.log(`[trial] run ${runId}`);
  let v = await waitFor(runId, ["NEEDS_INPUT", "AWAITING_APPROVAL"]);
  if (v.stage === "NEEDS_INPUT" && v.questions) {
    const answers = Object.fromEntries(v.questions.questions.map((q) => [q.id, q.options[0] ?? "Use your best judgement"]));
    console.log(`[trial] answering ${JSON.stringify(answers)}`);
    await runs.answerQuestions(runId, answers);
    v = await waitFor(runId, ["AWAITING_APPROVAL"]);
  }
  if (v.stage !== "AWAITING_APPROVAL" || !v.plan) throw new Error(`Planning ended ${v.stage}`);
  const plan = v.plan;
  console.log(`[trial] plan v${plan.version}: ${plan.plan.title}, estimate $${plan.estimateUsd}`);
  for (const s of plan.plan.scenes) console.log(`  ${s.id} ${s.route.padEnd(15)} ${s.title}`);
  if (plan.warnings.length) console.log(`[trial] warnings: ${plan.warnings.join(" | ")}`);
  if (v.usage.usd + plan.estimateUsd > maxUsd) {
    await runs.stopRun(runId, "DISCARDED");
    throw new Error(`Plan estimate $${plan.estimateUsd} + spent $${v.usage.usd.toFixed(2)} exceeds $${maxUsd}; discarded.`);
  }
  await runs.approvePlan(runId);
  v = await waitFor(runId, ["COMPLETED"]);
  const entries = await readUsageEntries(path.join(repoRoot, "runs", runId));
  const byStep = new Map<string, number>();
  for (const e of entries) byStep.set(e.phase, (byStep.get(e.phase) ?? 0) + e.usd);
  console.log("[trial] cost by step:");
  for (const [k, usd] of [...byStep.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(22)} $${usd.toFixed(4)}`);
  console.log(`[trial] ${v.stage}: $${v.usage.usd.toFixed(3)} in ${((Date.now() - started) / 60000).toFixed(1)} min`);
  for (const s of v.scenes) console.log(`  ${s.sceneId} v${s.version} ${s.status} ${s.route} ${s.clipSeconds?.toFixed(1) ?? "-"} s qa=${s.qa?.verdict ?? "-"}`);
  for (const e of v.events.filter((x) => x.kind === "supervisor_decision" || x.kind === "scene_dropped")) {
    console.log(`  ${e.kind}: ${JSON.stringify(e.data).slice(0, 300)}`);
  }
  if (v.stage === "COMPLETED") {
    console.log(`[trial] video: runs/${runId}/deliveries/r0/final.mp4`);
    code = 0;
  }
} catch (e) {
  console.error(e);
} finally {
  await worker.stop(10_000);
  if (runId) await removeSessionSandbox(path.join(repoRoot, "runs", runId)).catch(() => undefined);
  await closePool();
}
process.exit(code);
