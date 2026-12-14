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
// A fake voice (a tone as long as each sentence): only the narrated Hindi run uses it.
process.env.VV_TTS = "fake";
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
const { startNotifier } = await import("../delivery/notifier.js");
const { subscribeRunEvents } = await import("../delivery/live.js");
const { verifyToken } = await import("../delivery/signing.js");
const videos = await import("../delivery/videos.js");
const { getPool } = await import("../db/pool.js");
const { readFile, appendFile } = await import("node:fs/promises");
const upi = await import("../billing/upi.js");
const credits = await import("../billing/credits.js");
const { withTx } = await import("../db/pool.js");

const fake = makeFakeLlm();
setFakeLlm(fake);
await ensureDatabaseReady();
const worker = new PipelineWorker({
  handlers: STUDIO_HANDLERS, pollMs: 300, idlePollMs: 1000, watchdogMs: 30_000, retryBaseMs: 500,
  concurrency: { llm: 3, render: 2, io: 2 }, perRunLimit: 6,
});
worker.start();
const notifier = startNotifier(1000);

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
let buyerId: string | null = null;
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
  let liveEvents = 0;
  const unsubscribe = await subscribeRunEvents(runId, () => liveEvents++, () => undefined);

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

  // ---- milestone 6: live events, emails, signed links, share links ----
  unsubscribe();
  check(liveEvents > 20, `live events received (${liveEvents})`);
  check(v.video !== null && v.videoRound === 1, "view carries signed links to round 1");
  if (v.video && v.video.play.startsWith("/api/media/")) {
    const t = verifyToken<{ p: string }>(v.video.play.slice("/api/media/".length));
    check(t?.p === `${runId}/deliveries/r1/final.mp4`, "play link signs the round 1 file");
  }
  const outbox = async () => (await getPool().query<{ kind: string; status: string; dedupe_key: string }>(
    "SELECT kind, status, dedupe_key FROM notification_outbox WHERE run_id = $1 ORDER BY id", [runId])).rows;
  for (let i = 0; i < 20 && (await outbox()).some((r) => r.status !== "written"); i++) await new Promise((r) => setTimeout(r, 500));
  const mails = await outbox();
  check(mails.length === 2 && mails.every((m) => m.kind === "video_ready" && m.status === "written"),
    `two "video ready" emails written to files (first video + change): ${JSON.stringify(mails.map((m) => m.status))}`);
  const eml = await readFile(path.join(repoRoot, "runs", "_outbox", `${(await getPool().query<{ id: string }>(
    "SELECT id FROM notification_outbox WHERE run_id = $1 ORDER BY id LIMIT 1", [runId])).rows[0]!.id}-video_ready.eml`), "utf-8").catch(() => "");
  check(/Subject: Your video is ready/.test(eml) && eml.includes(`/studio/${runId}`), "email file has subject and link");

  const share = await videos.createShareLink(runId);
  check(share.round === 1, "share link points at the latest video");
  const opened = await videos.openShareLink(share.token);
  check(opened?.runId === runId && Boolean(opened?.playUrl), "share page resolves");
  await videos.revokeShareLinks(runId);
  check((await videos.openShareLink(share.token)) === null, "revoked link stops working");

  // A run that fails: planning throws, the run ends FAILED and a "video failed" email is queued.
  const failRun = await runs.createPlannedRun({
    request: "FAIL_PLAN please", seconds: 45, curriculum: { board: "CBSE", classLevel: 7, subject: "math" }, voice: false, fakeAi: true,
  });
  await runs.answerQuestions(failRun, { q1: "Pizza" }).catch(() => undefined);
  const deadline = Date.now() + 120_000;
  let fv = await runs.getPlannedRunView(failRun);
  while (fv.stage !== "FAILED" && Date.now() < deadline) {
    if (fv.stage === "NEEDS_INPUT") await runs.answerQuestions(failRun, { q1: "Pizza" });
    await new Promise((r) => setTimeout(r, 1000));
    fv = await runs.getPlannedRunView(failRun);
  }
  check(fv.stage === "FAILED", "failing run ends FAILED");
  let failMail: { kind: string; status: string } | undefined;
  for (let i = 0; i < 20; i++) {
    failMail = (await getPool().query<{ kind: string; status: string }>(
      "SELECT kind, status FROM notification_outbox WHERE run_id = $1", [failRun])).rows[0];
    if (failMail?.status === "written") break;
    await new Promise((r) => setTimeout(r, 500));
  }
  check(failMail?.kind === "video_failed" && failMail.status === "written", "\"video failed\" email written");

  // ---- milestone 7: a Hindi video voiced sentence by sentence, then the user's own voice ----
  const hiRun = await runs.createPlannedRun({
    request: "भिन्नों को जोड़ना समझाइए", seconds: 30, curriculum: { board: "CBSE", classLevel: 7, subject: "math" },
    voice: true, language: "hi", fakeAi: true,
  });
  console.log(`[e2e] Hindi run ${hiRun}`);
  await waitFor(hiRun, ["AWAITING_APPROVAL"]);
  await runs.approvePlan(hiRun);
  let hv = await waitFor(hiRun, ["COMPLETED"]);
  const hiScenes = (await getPool().query<{ scene_id: string; narration_beats: Array<{ start: number; end: number; text: string }> | null; voice_source: string | null; audio_seconds: number | null }>(
    "SELECT scene_id, narration_beats, voice_source, audio_seconds FROM scenes WHERE run_id = $1 ORDER BY scene_id, version", [hiRun])).rows;
  check(hiScenes.length === 2 && hiScenes.every((s) => s.voice_source === "tts" && s.narration_beats?.length === 2),
    "each Hindi scene voiced as two timed sentences");
  const b = hiScenes[0]?.narration_beats ?? [];
  check(b.length === 2 && b[1]!.start > b[0]!.end && Math.abs(b[1]!.start - b[0]!.end - 0.25) < 0.05,
    `second sentence starts after the first plus the pause (${JSON.stringify(b.map((x) => [x.start, x.end]))})`);
  const srt = await readFile(path.join(repoRoot, "runs", hiRun, "deliveries", "r0", "captions.srt"), "utf-8").catch(() => "");
  check(/[ऀ-ॿ]/.test(srt) && (srt.match(/-->/g) ?? []).length >= 4, "Hindi captions, one or more cues per sentence");
  const secondCue = /\n2\n(\d\d):(\d\d):(\d\d),(\d\d\d) -->/.exec(srt);
  const cueStart = secondCue ? Number(secondCue[3]) + Number(secondCue[4]) / 1000 : -1;
  check(Math.abs(cueStart - b[1]!.start) < 0.05, `second caption starts with the second sentence (${cueStart} s)`);
  const { grabFrame } = await import("../utils/videoFrames.js");
  const hiFrame = await grabFrame(path.join(repoRoot, "runs", hiRun, "deliveries", "r0", "final.mp4"), 2.5).catch(() => "(none)");
  console.log(`[e2e] Hindi frame for a visual check: ${hiFrame}`);

  // The user's own voice on scene 1: a 3 s recording replaces the narration of that scene only.
  const { toneWav } = await import("../voice/narration.js");
  await runs.useRecordedVoice(hiRun, "s1", { bytes: toneWav(3, 48000), type: "audio/wav" });
  let refusedSecond = false;
  await runs.useRecordedVoice(hiRun, "s2", { bytes: toneWav(2, 48000), type: "audio/wav" }).catch(() => { refusedSecond = true; });
  check(refusedSecond, "a second recording waits until the video has been updated");
  hv = await waitFor(hiRun, ["COMPLETED"]);
  const s1 = hv.scenes.find((s) => s.sceneId === "s1");
  check(s1?.voice === "user" && s1.version === 2, "scene 1 now uses the recording");
  check(hv.scenes.find((s) => s.sceneId === "s2")?.version === 1, "scene 2 was not touched");
  check(hv.videoRound === 1, "the updated video is delivered as a new version");
  const s1Clip = (await getPool().query<{ clip_seconds: number }>(
    "SELECT clip_seconds FROM scenes WHERE run_id = $1 AND scene_id = 's1' AND version = 2", [hiRun])).rows[0]?.clip_seconds ?? 0;
  check(Math.abs(s1Clip - 4) < 0.3, `scene 1 is as long as the recording plus a breath (${s1Clip} s)`);
  await runs.useRecordedVoice(hiRun, "s2", { bytes: Buffer.from("not audio at all, just text padding".repeat(40)), type: "text/plain" })
    .then(() => check(false, "non-audio upload refused"), () => check(true, "non-audio upload refused"));
  await removeSessionSandbox(path.join(repoRoot, "runs", hiRun)).catch(() => undefined);
  // ---- credits: no free video left -> refused; buy with UPI -> hold -> charge the real cost ----
  process.env.VV_FREE_VIDEOS = "0";
  process.env.VV_UPI_ID = "e2e.test@upi";
  process.env.VV_UPI_NAME = "E2E";
  process.env.VV_USD_INR = "90";
  process.env.VV_CREDIT_MARKUP = "5";
  buyerId = `e2e-billing-${Date.now()}`;
  await getPool().query("INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'E2E billing', $2, true)", [buyerId, `${buyerId}@example.invalid`]);
  const buyer = { userId: buyerId, isAdmin: false };
  const bRun = await runs.createPlannedRun({
    request: "Explain adding fractions with unlike denominators", seconds: 45,
    curriculum: { board: "CBSE", classLevel: 7, subject: "math" }, voice: false, fakeAi: true,
  }, buyer);
  await waitFor(bRun, ["NEEDS_INPUT", "AWAITING_APPROVAL"]);
  if ((await runs.getPlannedRunView(bRun)).stage === "NEEDS_INPUT") await runs.answerQuestions(bRun, { q1: "Pizza" });
  let bv = await waitFor(bRun, ["AWAITING_APPROVAL"]);
  const quote = bv.credits.quote!;
  check(Boolean(quote) && quote.hold > quote.expected && quote.expected === credits.creditsForUsd(bv.plan!.estimateUsd + bv.usage.usd),
    `quote: about ${quote?.expected} credits, ${quote?.hold} held`);
  let noCredits = "";
  await runs.approvePlan(bRun, buyer).catch((e: Error) => { noCredits = e.name; });
  check(noCredits === "CreditsError", "approval refused without credits (402)");

  const order = await upi.createOrder(buyerId, "starter");
  check(order.amountPaise > 19900 && order.amountPaise < 20000 && /^VV-/.test(order.refCode), `UPI order: ₹${upi.rupees(order.amountPaise)} ${order.refCode}`);
  const utr = String(100000000000 + Math.floor(Math.random() * 899999999999));
  await upi.submitUtr(buyerId, order.paymentId, utr);
  let dupUtr = false;
  const order2 = await upi.createOrder(buyerId, "starter");
  check(order2.amountPaise !== order.amountPaise, "two open orders get different amounts");
  await upi.submitUtr(buyerId, order2.paymentId, utr).catch(() => { dupUtr = true; });
  check(dupUtr, "a UTR can't be used twice");
  await upi.reviewPayment(order.paymentId, "approve", "e2e@admin");
  await upi.reviewPayment(order.paymentId, "approve", "e2e@admin"); // a double click adds nothing
  await upi.reviewPayment(order2.paymentId, "reject", "e2e@admin", "no payment found");
  check(await credits.balanceOf(buyerId) === 200, "approved payment adds the pack's credits once (200)");

  await runs.approvePlan(bRun, buyer);
  check(await credits.balanceOf(buyerId) === 200 - quote.hold, `approval holds ${quote.hold}`);
  // The fake AI costs nothing: record a real-looking build cost so delivery has something to charge.
  await appendFile(path.join(repoRoot, "runs", bRun, "usage.jsonl"), JSON.stringify({
    kind: "llm", at: new Date().toISOString(), phase: "e2e", label: "e2e build cost", model: "claude-sonnet-5-5",
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, fallback: false, usd: 0.3, knownPrice: true,
  }) + "\n", "utf-8");
  bv = await waitFor(bRun, ["COMPLETED"]);
  const realCost = credits.creditsForUsd(bv.usage.usd);
  check(bv.credits.billing === "credits" && bv.credits.charged === Math.min(realCost, quote.hold) && bv.credits.held === 0,
    `delivery charged the real cost (${bv.credits.charged} of ${quote.hold} held)`);
  check(await credits.balanceOf(buyerId) === 200 - bv.credits.charged, "unused hold returned");
  const before = await credits.balanceOf(buyerId);
  await withTx(async (c) => {
    await credits.holdForRound(c, { userId: buyerId!, runId: bRun, round: 99, baselineCredits: realCost, what: "test", quote: { expected: 5, hold: 10 } });
  });
  await withTx((c) => credits.settleRunHolds(c, bRun, "refund"));
  await withTx((c) => credits.settleRunHolds(c, bRun, "refund"));
  check(await credits.balanceOf(buyerId) === before, "a failed round refunds its whole hold (once)");
  await removeSessionSandbox(path.join(repoRoot, "runs", bRun)).catch(() => undefined);

  console.log(`[e2e] fake AI calls: ${JSON.stringify(fake.calls)}`);
  console.log(`[e2e] ${((Date.now() - started) / 1000).toFixed(0)} s, ${failures.length} failure(s)`);
} catch (e) {
  failures.push(String(e));
  console.error(e);
} finally {
  notifier.stop();
  await worker.stop(10_000);
  if (buyerId) {
    // The test buyer and their payments go; their runs stay like other e2e runs (no owner).
    await getPool().query("DELETE FROM credit_ledger WHERE user_id = $1", [buyerId]).catch(() => undefined);
    await getPool().query("DELETE FROM upi_payments WHERE user_id = $1", [buyerId]).catch(() => undefined);
    await getPool().query("UPDATE runs SET user_id = NULL WHERE user_id = $1", [buyerId]).catch(() => undefined);
    await getPool().query("DELETE FROM users WHERE id = $1", [buyerId]).catch(() => undefined);
  }
  if (createdRun) await removeSessionSandbox(path.join(repoRoot, "runs", createdRun)).catch(() => undefined);
  await closePool();
}
process.exit(failures.length ? 1 : 0);
