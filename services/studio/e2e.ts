/**
 * No-cost end-to-end test of planned runs: the real database, worker, renderer and
 * ffmpeg, with a fake Claude (services/studio/fakeLlm.ts) and no text to speech.
 *
 *   npm run e2e:studio
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const envFile = path.join(repoRoot, "apps", "web", ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
process.env.VV_TTS = "off";
process.env.VV_FINAL_QUALITY = process.env.VV_FINAL_QUALITY ?? "low";

const { setFakeLlm } = await import("../llm/claude.js");
const { makeFakeLlm } = await import("./fakeLlm.js");
const { PipelineWorker } = await import("../orchestrator/executor.js");
const { ensureDatabaseReady } = await import("../pipeline/export.js");
const { STUDIO_HANDLERS } = await import("./handlers.js");
const runs = await import("./runs.js");
const { probeDurationSeconds } = await import("../utils/videoFrames.js");
const { closePool } = await import("../db/pool.js");
const { removeSessionSandbox } = await import("../sandbox/runner.js");

const fake = makeFakeLlm();
setFakeLlm(fake);
await ensureDatabaseReady();
const worker = new PipelineWorker({
  handlers: STUDIO_HANDLERS, pollMs: 300, idlePollMs: 1000, watchdogMs: 30_000, retryBaseMs: 500,
  concurrency: { llm: 3, render: 2, io: 2 }, perRunLimit: 6,
});
worker.start();

const failures: string[] = [];
function check(ok: boolean, what: string): void {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${what}`);
  if (!ok) failures.push(what);
}

async function waitFor(runId: string, stages: string[], timeoutMs = 15 * 60_000) {
  const until = Date.now() + timeoutMs;
  let last = "";
  for (;;) {
    const v = await runs.getPlannedRunView(runId);
    const line = `${v.stage} ${v.status} ` + v.scenes.map((s) => `${s.sceneId}v${s.version}:${s.status}`).join(" ");
    if (line !== last) console.log(`[e2e] ${line}`);
    last = line;
    if (v.stage && stages.includes(v.stage)) return v;
    if (v.stage === "FAILED" || v.stage === "CANCELLED") {
      console.log(JSON.stringify(v.steps.filter((s) => s.error), null, 2));
      throw new Error(`Run ended ${v.stage}`);
    }
    if (Date.now() > until) throw new Error(`Timed out waiting for ${stages.join("/")}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const started = Date.now();
let createdRun: string | null = null;
try {
  const runId = await runs.createPlannedRun({
    request: "Explain adding fractions with unlike denominators",
    seconds: 45,
    curriculum: { board: "CBSE", classLevel: 7, subject: "math" },
    voice: false,
    fakeAi: true,
  });
  createdRun = runId;
  console.log(`[e2e] run ${runId}`);

  let v = await waitFor(runId, ["NEEDS_INPUT", "AWAITING_APPROVAL"]);
  check(v.stage === "NEEDS_INPUT" && v.questions?.questions.length === 1, "intake asks one question");
  await runs.answerQuestions(runId, { q1: "Pizza" });

  v = await waitFor(runId, ["AWAITING_APPROVAL"]);
  check(v.plan?.plan.scenes.length === 4, "plan has 4 scenes");
  check((v.plan?.estimateUsd ?? 0) > 0, `plan estimate $${v.plan?.estimateUsd}`);
  check(v.plan?.plan.scenes.map((s) => s.id).join(",") === "s1,s2,s3,s4", "scene ids normalized");

  const edit = v.plan!.plan;
  const saved = await runs.savePlanEdits(runId, {
    title: edit.title,
    scenes: edit.scenes.map((s) => ({ ...s, title: s.id === "s1" ? "Adding unlike fractions" : s.title })),
  });
  check(saved.version === 2, "user edit saved as plan v2");
  let refused = false;
  try {
    await runs.refineRun(runId, "too early");
  } catch {
    refused = true;
  }
  check(refused, "refine refused before delivery");

  await runs.approvePlan(runId);
  v = await waitFor(runId, ["COMPLETED"]);
  const byId = new Map(v.scenes.map((s) => [s.sceneId, s]));
  check(v.scenes.length === 4, "4 scenes delivered");
  check(byId.get("s1")?.title === "Adding unlike fractions", "edited title used");
  check(byId.get("s2")?.version === 1 && byId.get("s2")?.status === "ready", "s2 fixed within its first version");
  check(v.steps.some((s) => s.id === "fix.s2.v1.1" && s.status === "succeeded"), "fix step ran for s2");
  check(byId.get("s3")?.version === 2 && byId.get("s3")?.route === "scene.template", "supervisor rerouted s3 to a template (v2)");
  check(v.events.some((e) => e.kind === "supervisor_decision"), "supervisor decision recorded");
  check(v.steps.some((s) => s.id === "qafinal.r0" && s.status === "succeeded"), "final review ran");
  check(v.hasVideo, "video delivered");
  const finalPath = path.join(repoRoot, "runs", runId, "deliveries", "r0", "final.mp4");
  const seconds = await probeDurationSeconds(finalPath);
  const sum = v.scenes.reduce((t, s) => t + (s.clipSeconds ?? 0), 0);
  check(Math.abs(seconds - sum) < 1.0, `final video ${seconds.toFixed(1)} s = sum of clips ${sum.toFixed(1)} s`);
  check(v.scenes.every((s) => s.hasThumb), "every scene has a thumbnail");

  await runs.refineRun(runId, "Make the recap a bit longer");
  v = await waitFor(runId, ["BUILDING"], 10_000).catch(() => v);
  v = await waitFor(runId, ["COMPLETED"]);
  const s4 = v.scenes.find((s) => s.sceneId === "s4");
  check(s4?.version === 2 && s4.title === "Recap: the rule", "refine rebuilt s4 only");
  check(v.scenes.filter((s) => s.sceneId !== "s4").every((s) => !v.steps.some((x) => x.id.startsWith(`build.${s.sceneId}.v${s.version + 1}`))), "other scenes reused");
  check(existsSync(path.join(repoRoot, "runs", runId, "deliveries", "r1", "final.mp4")), "round 1 delivered");
  console.log(`[e2e] fake AI calls: ${JSON.stringify(fake.calls)}`);
  console.log(`[e2e] ${((Date.now() - started) / 1000).toFixed(0)} s, ${failures.length} failure(s)`);
} catch (e) {
  failures.push(String(e));
  console.error(e);
} finally {
  await worker.stop(10_000);
  if (createdRun) await removeSessionSandbox(path.join(repoRoot, "runs", createdRun)).catch(() => undefined);
  await closePool();
}
process.exit(failures.length ? 1 : 0);
