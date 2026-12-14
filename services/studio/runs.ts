import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { summarizeUsage, type UsageSummary } from "../llm/usage.js";
import { wakeWorkers } from "../orchestrator/executor.js";
import {
  cancelPlannedRun, getRunWithNodes, insertPlannedRun, listGraphEvents, scheduleGraph,
  type NodeRow, type RunStage,
} from "../orchestrator/store.js";
import { getPool } from "../db/pool.js";
import { assertCanPlan, hasFreeVideo, lockUser, type Viewer } from "../auth/access.js";
import { creditsForUsd, holdForRound, quoteFor, runCredits, runSpentUsd, type RunCredits } from "../billing/credits.js";
import { hostPath, runInSandboxOrThrow } from "../sandbox/runner.js";
import { probeDurationSeconds } from "../utils/videoFrames.js";
import { activeShareLink, videoLinks, type ShareLink, type VideoLinks } from "../delivery/videos.js";
import { compileBuild, node, parseStepId } from "./compiler.js";
import { PlannedRunInputSchema, runBudgetUsd, type PlannedRunInput } from "./context.js";
import {
  approvePlanRow, getPlan, getRunRow, insertPlan, insertSceneVersion, latestVersion, listPlans, listQuestions,
  listSceneRows, saveAnswers, updateScene, type SceneRow,
} from "./db.js";
import { validatePlan } from "./guardrails.js";
import { ensureDir, runDirOf, slash } from "./paths.js";
import { estimateStepUsd, SCENE_ROUTE_DEFS } from "./registry.js";
import { PlanEditSchema, type IntakeQuestion, type Plan, type QaVerdict, type SceneSpec } from "./schemas.js";
import { estimatePlanUsd } from "./steps/planning.js";
import { secondsForAudio } from "./steps/scene.js";

/**
 * API of planned runs: what the web app calls. Each action checks the run's stage
 * inside the same transaction that changes the graph, so double clicks and races
 * between tabs can't schedule work twice.
 */

export class StageError extends Error {
  constructor(public readonly stage: string | null, action: string) {
    super(`Can't ${action} while the run is ${stage ?? "in an unknown state"}.`);
    this.name = "StageError";
  }
}

function requireStage(stage: string | null, allowed: RunStage[], action: string): void {
  if (!stage || !allowed.includes(stage as RunStage)) throw new StageError(stage, action);
}

async function ensureReady(): Promise<void> {
  const { ensureDatabaseReady } = await import("../pipeline/export.js");
  await ensureDatabaseReady();
}

/** Who is acting: the signed-in account (null for scripts and tests: no owner, no limits). */
export type Actor = Pick<Viewer, "userId" | "isAdmin"> | null;

export async function createPlannedRun(raw: unknown, actor: Actor = null): Promise<string> {
  const input: PlannedRunInput = PlannedRunInputSchema.parse(raw);
  await ensureReady();
  const runId = randomUUID();
  await ensureDir(runDirOf(runId));
  await insertPlannedRun(runId, input, { addNodes: [node("intake", "intake.1", null, { round: 1 })], stage: "UNDERSTANDING" }, "user", {
    userId: actor?.userId ?? null,
    check: actor ? async (c) => {
      await lockUser(c, actor.userId);
      await assertCanPlan(actor, c);
    } : undefined,
  });
  wakeWorkers();
  return runId;
}

export async function answerQuestions(runId: string, answers: Record<string, string>): Promise<void> {
  runDirOf(runId);
  await scheduleGraph(runId, async ({ c, run, nodes }) => {
    requireStage(run.stage, ["NEEDS_INPUT"], "answer questions");
    const { rows } = await c.query<{ round: number }>(
      "SELECT round FROM questions WHERE run_id = $1 AND answers IS NULL ORDER BY round DESC LIMIT 1",
      [runId]
    );
    if (!rows[0]) throw new StageError(run.stage, "answer questions (none are open)");
    const clean = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k.slice(0, 20), String(v).slice(0, 500)]));
    await saveAnswers(runId, rows[0].round, clean, c);
    const n = nodes.filter((x) => x.route === "intake").length + 1;
    return { stage: "UNDERSTANDING", addNodes: [node("intake", `intake.${n}`, null, { round: n })] };
  }, "user");
  wakeWorkers();
}

/** Saves the user's edits of the draft plan as a new plan version. Returns rule warnings. */
export async function savePlanEdits(runId: string, raw: unknown): Promise<{ version: number; warnings: string[] }> {
  const edit = PlanEditSchema.parse(raw);
  const run = await getRunRow(runId);
  requireStage(run.stage, ["AWAITING_APPROVAL"], "edit the plan");
  const current = await getPlan(runId, run.plan_version);
  if (!current) throw new StageError(run.stage, "edit the plan (no plan yet)");
  const byId = new Map(current.plan.scenes.map((s) => [s.id, s]));
  const scenes: SceneSpec[] = edit.scenes.map((e, i) => {
    const old = byId.get(e.id);
    const route = e.route;
    const keepComponents = old && old.route === route;
    let components = keepComponents ? old!.components : [];
    if (route === "scene.template" && components.length === 0) {
      components = [{ type: "TextBlock", argsJson: JSON.stringify({ text: e.narration.slice(0, 220) }) }];
    }
    return {
      id: `s${i + 1}`,
      title: e.title,
      goal: e.goal,
      route,
      narration: e.narration,
      visual: e.visual,
      components,
      caption: e.caption ?? old?.caption ?? "",
      startState: old?.startState ?? "",
      endState: old?.endState ?? "",
      qa: old?.qa ?? "full",
    };
  });
  const plan: Plan = { ...current.plan, title: edit.title, scenes };
  const input = PlannedRunInputSchema.parse(run.input);
  const warnings = validatePlan(plan, input.seconds);
  const version = await insertPlan(runId, plan, "user", estimatePlanUsd(plan), null);
  return { version, warnings };
}

export async function regeneratePlan(runId: string, feedback: string): Promise<void> {
  await scheduleGraph(runId, async ({ run, nodes }) => {
    requireStage(run.stage, ["AWAITING_APPROVAL"], "regenerate the plan");
    const current = await getPlan(runId, run.plan_version);
    const n = nodes.filter((x) => x.route === "plan").length + 1;
    return {
      stage: "PLANNING",
      addNodes: [node("plan", `plan.${n}`, null, {
        feedback: feedback.trim().slice(0, 2000),
        previous: current?.plan.scenes.map((s) => s.title).join("; ") ?? "",
      })],
    };
  }, "user");
  wakeWorkers();
}

/** Approves the latest plan: scene rows v1 and the whole build graph, in one transaction. */
export async function approvePlan(runId: string, actor: Actor = null): Promise<void> {
  await scheduleGraph(runId, async ({ c, run }) => {
    requireStage(run.stage, ["AWAITING_APPROVAL"], "approve the plan");
    const plan = await getPlan(runId, run.plan_version, c);
    if (!plan) throw new StageError(run.stage, "approve (no plan)");
    if (actor) {
      // The build is what spends: admins pay nothing, then a free video, then credits.
      await lockUser(c, actor.userId);
      let billing: "admin" | "free" | "credits" = "admin";
      if (!actor.isAdmin) {
        billing = (await hasFreeVideo(actor, c)) ? "free" : "credits";
        if (billing === "credits") {
          await holdForRound(c, {
            userId: actor.userId, runId, round: 0, baselineCredits: 0, what: "This video",
            quote: quoteFor(await runSpentUsd(runId), estimatePlanUsd(plan.plan)),
          });
        }
      }
      await c.query("UPDATE runs SET billing = $2 WHERE run_id = $1", [runId, billing]);
    }
    await approvePlanRow(runId, plan.version, c);
    for (const [i, s] of plan.plan.scenes.entries()) {
      await insertSceneVersion({ runId, sceneId: s.id, version: 1, position: i + 1, route: s.route, spec: s }, c);
    }
    const refs = plan.plan.scenes.map((s) => ({
      sceneId: s.id, version: 1, narrate: true, qa: s.qa !== "none",
      mode: SCENE_ROUTE_DEFS[s.route].aiCode ? ("write" as const) : ("template" as const),
    }));
    return { ...compileBuild(refs, 0, plan.plan.qaFinal), stage: "BUILDING" };
  }, "user");
  wakeWorkers();
}

export async function stopRun(runId: string, how: "CANCELLED" | "DISCARDED"): Promise<void> {
  const run = await getRunRow(runId);
  const allowed: RunStage[] = how === "DISCARDED"
    ? ["NEEDS_INPUT", "AWAITING_APPROVAL", "PLANNING", "UNDERSTANDING"]
    : ["UNDERSTANDING", "NEEDS_INPUT", "PLANNING", "AWAITING_APPROVAL", "BUILDING", "DELIVERING"];
  requireStage(run.stage, allowed, how === "DISCARDED" ? "discard" : "cancel");
  await cancelPlannedRun(runId, how);
}

/** Expected AI cost of one change after delivery: the refine call plus about two scene rebuilds. */
export function refineEstimateUsd(): number {
  const scene = estimateStepUsd("narrate") + estimateStepUsd("build") + 0.5 * estimateStepUsd("fix") + estimateStepUsd("qa");
  return Math.round((estimateStepUsd("refine") + 2 * scene) * 100) / 100;
}

export async function refineRun(runId: string, request: string, actor: Actor = null): Promise<void> {
  const text = request.trim();
  if (text.length < 3) throw new Error("Describe the change you want.");
  const spent = actor && !actor.isAdmin ? await runSpentUsd(runId) : 0;
  await scheduleGraph(runId, async ({ c, run, nodes }) => {
    requireStage(run.stage, ["COMPLETED"], "refine");
    const round = nodes.filter((x) => x.route === "assemble").length;
    if (actor && !actor.isAdmin) {
      // Changes are paid with credits, also on a free video: hold now, charge the real cost on delivery.
      await lockUser(c, actor.userId);
      await holdForRound(c, {
        userId: actor.userId, runId, round, baselineCredits: creditsForUsd(spent), what: "This change",
        quote: quoteFor(0, refineEstimateUsd()),
      });
    }
    return { stage: "BUILDING", addNodes: [node("refine", `refine.${round}`, null, { request: text.slice(0, 2000), round })] };
  }, "user");
  wakeWorkers();
}

// ---- your own voice -------------------------------------------------------------------

export const RECORDING_LIMITS = { maxBytes: 10 * 1024 * 1024, maxSeconds: 60, minSeconds: 0.5 };

const RECORDING_TYPES: Record<string, string> = {
  "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/aac": "aac",
  "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav",
  "video/webm": "webm",
};

export class RecordingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordingError";
  }
}

/**
 * Replaces a delivered scene's narration with the user's recording. Only that scene is
 * re-timed (or rebuilt, for template scenes) and rendered again; no AI is used. The
 * captions keep showing the scene's written narration.
 */
export async function useRecordedVoice(
  runId: string, sceneId: string, audio: { bytes: Buffer; type: string }
): Promise<void> {
  runDirOf(runId);
  const ext = RECORDING_TYPES[audio.type.split(";")[0]!.trim().toLowerCase()];
  if (!ext) throw new RecordingError("Upload an audio file (webm, ogg, m4a, mp3 or wav).");
  if (audio.bytes.length > RECORDING_LIMITS.maxBytes) throw new RecordingError("The recording is larger than 10 MB.");
  if (audio.bytes.length < 1000) throw new RecordingError("The recording is empty.");
  const run = await getRunRow(runId);
  requireStage(run.stage, ["COMPLETED"], "use a recording");
  const current = await latestVersion(runId, sceneId);
  if (!current || !["ready", "degraded"].includes(current.status)) {
    throw new RecordingError("This scene has no finished version to put your voice on.");
  }

  // Convert outside the transaction (slow): mono, even loudness, leading silence trimmed.
  const dir = await ensureDir(path.join(runDirOf(runId), "voice"));
  const stamp = Date.now();
  // Distinct name: a .wav upload would otherwise be both ffmpeg's input and its output.
  const raw = path.join(dir, `${sceneId}-${stamp}.upload.${ext}`);
  const out = path.join(dir, `${sceneId}-${stamp}.wav`);
  await writeFile(raw, audio.bytes);
  await runInSandboxOrThrow({
    tool: "ffmpeg",
    label: "recorded-voice",
    workDir: runDirOf(runId),
    timeoutMs: 2 * 60 * 1000,
    args: ["-y", "-i", hostPath(raw), "-vn", "-af",
      "silenceremove=start_periods=1:start_threshold=-45dB,loudnorm=I=-16:TP=-1.5:LRA=11", "-ac", "1", "-ar", "48000",
      "-c:a", "pcm_s16le", hostPath(out)],
  });
  const seconds = await probeDurationSeconds(out);
  if (seconds < RECORDING_LIMITS.minSeconds) throw new RecordingError("The recording has no sound.");
  if (seconds > RECORDING_LIMITS.maxSeconds) throw new RecordingError("Keep each scene's recording under 60 seconds.");

  await scheduleGraph(runId, async ({ c, run, nodes }) => {
    requireStage(run.stage, ["COMPLETED"], "use a recording");
    const cur = await latestVersion(runId, sceneId, c);
    if (!cur || cur.version !== current.version) throw new StageError(run.stage, "use a recording (the scene changed)");
    const version = cur.version + 1;
    await insertSceneVersion({
      runId, sceneId, version, position: cur.position, route: cur.route, spec: cur.spec, patches: cur.patches,
      seconds: secondsForAudio(seconds), audioPath: slash(out), audioSeconds: seconds,
      narrationBeats: null, voiceSource: "user", note: "Narration recorded by the user.",
    }, c);
    await updateScene(runId, sceneId, cur.version, { status: "superseded" }, c);
    const round = nodes.filter((x) => x.route === "assemble").length;
    const mode = SCENE_ROUTE_DEFS[cur.route].aiCode ? ("retime" as const) : ("template" as const);
    return {
      ...compileBuild([{ sceneId, version, mode, qa: false, narrate: false }], round, false),
      stage: "BUILDING",
      events: [{ kind: "voice_recorded", nodeId: null, data: { sceneId, version, seconds: Math.round(seconds * 10) / 10 } }],
    };
  }, "user");
  wakeWorkers();
}

// ---- view -----------------------------------------------------------------------------

export interface SceneView {
  sceneId: string;
  version: number;
  position: number;
  route: string;
  title: string;
  goal: string;
  narration: string;
  status: SceneRow["status"];
  seconds: number | null;
  clipSeconds: number | null;
  hasThumb: boolean;
  /** "tts", "user" (the user's recording) or null (no voice). */
  voice: SceneRow["voice_source"];
  qa: QaVerdict | null;
  note: string | null;
  history: SceneRow["history"];
  /** Current version's steps: build progress for the card. */
  steps: Array<{ id: string; route: string; status: string; attempts: number; error: string | null }>;
  versions: number;
}

export interface PlannedRunView {
  runId: string;
  kind: "planned";
  createdAt: string;
  /** When the latest video was delivered (null until there is one). */
  videoReadyAt: string | null;
  stage: string | null;
  status: string;
  input: PlannedRunInput;
  brief: unknown;
  questions: { round: number; questions: IntakeQuestion[] } | null;
  plan: { version: number; plan: Plan; estimateUsd: number; source: string; status: string; warnings: string[] } | null;
  planVersions: number;
  scenes: SceneView[];
  steps: Array<{ id: string; route: string; status: string; sceneId: string | null; attempts: number; error: string | null }>;
  events: Array<{ seq: string; at: string; kind: string; nodeId: string | null; data: unknown }>;
  usage: UsageSummary;
  budgetUsd: number;
  hasVideo: boolean;
  /** Signed play / download links of the latest video (expire after an hour). */
  video: VideoLinks | null;
  /** Round of the video the links point at (changes when a refinement is delivered). */
  videoRound: number | null;
  share: ShareLink | null;
  review: unknown;
  /** Credits: how the run is paid, what is held and charged, and quotes for the next steps. */
  credits: RunCredits & {
    /** Before approval: what building this plan would hold (and is expected to cost), if paid with credits. */
    quote: { expected: number; hold: number } | null;
    /** What one change after delivery holds. */
    refineHold: number;
    /** Credits so far at the real AI cost (planning included). */
    usedSoFar: number;
  };
}

const ROUTE_ORDER = ["intake", "research", "plan", "narrate", "build", "check", "fix", "render", "qa", "degrade",
  "supervise", "refine", "assemble", "qafinal", "deliver"];

function chainKey(x: NodeRow): number {
  const n = parseStepId(x.node_id).n ?? 0;
  // check 1, fix 1, check 2, ... all sit between build and render
  if (x.route === "check" || x.route === "fix") return ROUTE_ORDER.indexOf("check") * 1000 + n * 2 + (x.route === "fix" ? 1 : 0);
  return ROUTE_ORDER.indexOf(x.route) * 1000;
}

/** Creation order; steps created together follow the chain's order (check 1, fix 1, check 2...). */
function stepOrder(a: NodeRow, b: NodeRow): number {
  return a.created_at.getTime() - b.created_at.getTime() || chainKey(a) - chainKey(b);
}

/** One scene version's steps in chain order (the supervisor step that created it first). */
function sceneStepOrder(a: NodeRow, b: NodeRow): number {
  const k = (x: NodeRow) => (x.route === "supervise" ? -1 : chainKey(x));
  return k(a) - k(b);
}

function stepView(x: NodeRow) {
  return {
    id: x.node_id, route: x.route, status: x.status, sceneId: x.scene_id, attempts: x.attempts,
    error: x.last_error ? x.last_error.slice(0, 400) : null,
  };
}

export async function getPlannedRunView(runId: string): Promise<PlannedRunView> {
  runDirOf(runId);
  await ensureReady();
  const { run, nodes } = await getRunWithNodes(runId);
  if (run.kind !== "planned") throw new StageError(run.stage, "show a legacy run as planned");
  const [rows, questions, plans, events, usage] = await Promise.all([
    listSceneRows(runId), listQuestions(runId), listPlans(runId), listGraphEvents(runId, 0, 2000),
    summarizeUsage(runDirOf(runId)),
  ]);
  const latestPlan = plans.at(-1) ?? null;
  const planWarnings = [...events].reverse().find((e) => e.kind === "plan_ready")?.data.warnings as string[] | undefined;

  const latestByScene = new Map<string, SceneRow>();
  const versionCount = new Map<string, number>();
  for (const r of rows) {
    versionCount.set(r.scene_id, (versionCount.get(r.scene_id) ?? 0) + 1);
    const cur = latestByScene.get(r.scene_id);
    if (!cur || r.version > cur.version) latestByScene.set(r.scene_id, r);
  }
  const scenes = [...latestByScene.values()]
    .filter((s) => s.status !== "removed")
    .sort((a, b) => a.position - b.position)
    .map((s): SceneView => ({
      sceneId: s.scene_id, version: s.version, position: s.position, route: s.route, title: s.spec.title,
      goal: s.spec.goal, narration: s.spec.narration, status: s.status, seconds: s.seconds, clipSeconds: s.clip_seconds,
      hasThumb: Boolean(s.thumb_path), voice: s.voice_source, qa: (s.qa as QaVerdict | null) ?? null, note: s.note,
      history: rows.filter((r) => r.scene_id === s.scene_id).flatMap((r) => r.history).slice(-12),
      steps: nodes
        .filter((x) => x.scene_id === s.scene_id && (parseStepId(x.node_id).version === s.version || x.route === "supervise"))
        .sort(sceneStepOrder)
        .map((x) => ({ id: x.node_id, route: x.route, status: x.status, attempts: x.attempts, error: x.last_error?.slice(0, 300) ?? null })),
      versions: versionCount.get(s.scene_id) ?? 1,
    }));

  // Latest round whose video was delivered (deliver.rN succeeded).
  const deliveredRounds = nodes
    .filter((x) => x.route === "deliver" && x.status === "succeeded")
    .map((x) => parseStepId(x.node_id).round ?? 0);
  const delivered = deliveredRounds.length ? Math.max(...deliveredRounds) : null;
  const readyTimes = nodes
    .filter((x) => x.route === "deliver" && x.status === "succeeded" && x.finished_at)
    .map((x) => x.finished_at!.getTime());
  const openQuestions = run.stage === "NEEDS_INPUT" ? questions.filter((q) => !q.answers).at(-1) : undefined;
  const reviewPath = (run.artifacts as Record<string, string | undefined>)?.critiqueJson;
  const review = reviewPath ? await readFile(reviewPath, "utf-8").then(JSON.parse).catch(() => null) : null;

  return {
    runId,
    kind: "planned",
    createdAt: run.created_at.toISOString(),
    videoReadyAt: readyTimes.length ? new Date(Math.max(...readyTimes)).toISOString() : null,
    stage: run.stage,
    status: run.status,
    input: run.input as PlannedRunInput,
    brief: run.brief ?? null,
    questions: openQuestions ? { round: openQuestions.round, questions: openQuestions.questions } : null,
    plan: latestPlan
      ? {
          version: latestPlan.version, plan: latestPlan.plan, estimateUsd: Number(latestPlan.estimate_usd),
          source: latestPlan.source, status: latestPlan.status, warnings: latestPlan.source === "planner" ? planWarnings ?? [] : [],
        }
      : null,
    planVersions: plans.length,
    scenes,
    steps: [...nodes].sort(stepOrder).map(stepView),
    events: events.slice(-80).map((e) => ({ seq: String(e.seq), at: new Date(e.at).toISOString(), kind: e.kind, nodeId: e.node_id, data: e.data })),
    usage,
    budgetUsd: runBudgetUsd(),
    hasVideo: delivered !== null,
    video: delivered !== null ? await videoLinks(runId, latestPlan?.plan.title ?? "video", delivered).catch(() => null) : null,
    videoRound: delivered,
    share: await activeShareLink(runId),
    review,
    credits: {
      ...(await runCredits(runId, run.billing ?? null)),
      quote: latestPlan && run.stage === "AWAITING_APPROVAL" ? quoteFor(usage.usd, estimatePlanUsd(latestPlan.plan)) : null,
      refineHold: quoteFor(0, refineEstimateUsd()).hold,
      usedSoFar: creditsForUsd(usage.usd),
    },
  };
}

/** Paths the web app may stream for a planned run. */
export async function sceneThumbPath(runId: string, sceneId: string): Promise<string | null> {
  runDirOf(runId);
  const { rows } = await getPool().query<{ thumb_path: string | null }>(
    `SELECT thumb_path FROM scenes WHERE run_id = $1 AND scene_id = $2 AND thumb_path IS NOT NULL
     ORDER BY version DESC LIMIT 1`,
    [runId, sceneId]
  );
  return rows[0]?.thumb_path ?? null;
}

export interface PlannedRunSummary {
  runId: string;
  createdAt: string;
  /** When the latest video was delivered (null until there is one). */
  videoReadyAt: string | null;
  stage: string | null;
  status: string;
  request: string;
  title: string | null;
}

/** The viewer's runs (admins and scripts: every run, including runs made before login). */
export async function listPlannedRuns(viewer: Actor = null, limit = 100): Promise<PlannedRunSummary[]> {
  await ensureReady();
  const all = !viewer || viewer.isAdmin;
  const { rows } = await getPool().query<{
    run_id: string; created_at: Date; ready_at: Date | null; stage: string | null; status: string; input: { request?: string }; brief: { title?: string } | null;
  }>(
    `SELECT run_id, created_at, stage, status, input, brief,
       (SELECT max(n.finished_at) FROM nodes n
        WHERE n.run_id = runs.run_id AND n.route = 'deliver' AND n.status = 'succeeded') AS ready_at
     FROM runs
     WHERE kind = 'planned' AND ($2::boolean OR user_id = $3)
     ORDER BY created_at DESC LIMIT $1`,
    [limit, all, viewer?.userId ?? null]
  );
  return rows.map((r) => ({
    runId: r.run_id, createdAt: r.created_at.toISOString(), videoReadyAt: r.ready_at ? r.ready_at.toISOString() : null,
    stage: r.stage, status: r.status,
    request: r.input?.request ?? "", title: r.brief?.title ?? null,
  }));
}
