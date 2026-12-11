import { getPool, type Db } from "../db/pool.js";
import type { NarrationBeat } from "../pipeline/captions.js";
import type { Brief, IntakeQuestion, Plan, SceneRoute, SceneSpec } from "./schemas.js";

/** Database access for planned runs: scenes (versioned), plans, questions, fix memory. */

export type SceneStatus = "planned" | "building" | "ready" | "degraded" | "failed" | "superseded" | "removed";

export interface SceneHistoryEntry {
  at: string;
  version: number;
  step: string;
  kind: "error" | "quality" | "fixed" | "rendered" | "qa" | "patch" | "degraded" | "note";
  summary: string;
}

export interface SceneRow {
  run_id: string;
  scene_id: string;
  version: number;
  position: number;
  route: SceneRoute;
  spec: SceneSpec;
  status: SceneStatus;
  seconds: number | null;
  audio_path: string | null;
  audio_seconds: number | null;
  code_path: string | null;
  clean_code_path: string | null;
  clip_path: string | null;
  clip_seconds: number | null;
  timeline: unknown;
  thumb_path: string | null;
  frames: string[] | null;
  qa: unknown;
  history: SceneHistoryEntry[];
  pending_fix: { signature: string; errorClass: string; error: string } | null;
  patches: number;
  note: string | null;
  /** When each narration sentence is spoken (null: one block, timed by length). */
  narration_beats: NarrationBeat[] | null;
  /** "tts", "user" (recorded by the user) or null (no voice). */
  voice_source: "tts" | "user" | null;
  updated_at: Date;
}

const db = (c?: Db): Db => c ?? getPool();

// ---- scenes ---------------------------------------------------------------------------

export async function insertSceneVersion(
  row: {
    runId: string; sceneId: string; version: number; position: number; route: SceneRoute; spec: SceneSpec;
    seconds?: number | null; audioPath?: string | null; audioSeconds?: number | null; codePath?: string | null;
    cleanCodePath?: string | null; clipPath?: string | null; clipSeconds?: number | null; patches?: number;
    history?: SceneHistoryEntry[]; note?: string | null;
    narrationBeats?: NarrationBeat[] | null; voiceSource?: SceneRow["voice_source"];
  },
  c?: Db
): Promise<void> {
  await db(c).query(
    `INSERT INTO scenes (run_id, scene_id, version, position, route, spec, seconds, audio_path, audio_seconds,
                         code_path, clean_code_path, clip_path, clip_seconds, patches, history, note,
                         narration_beats, voice_source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     ON CONFLICT (run_id, scene_id, version) DO NOTHING`,
    [row.runId, row.sceneId, row.version, row.position, row.route, JSON.stringify(row.spec), row.seconds ?? null,
     row.audioPath ?? null, row.audioSeconds ?? null, row.codePath ?? null, row.cleanCodePath ?? null,
     row.clipPath ?? null, row.clipSeconds ?? null, row.patches ?? 0, JSON.stringify(row.history ?? []), row.note ?? null,
     row.narrationBeats ? JSON.stringify(row.narrationBeats) : null, row.voiceSource ?? null]
  );
}

export async function getSceneVersion(runId: string, sceneId: string, version: number, c?: Db): Promise<SceneRow> {
  const { rows } = await db(c).query<SceneRow>(
    "SELECT * FROM scenes WHERE run_id = $1 AND scene_id = $2 AND version = $3",
    [runId, sceneId, version]
  );
  if (!rows[0]) throw new Error(`Scene ${sceneId} v${version} of run ${runId} not found.`);
  return rows[0];
}

/** Every version of every scene, in play order then version. */
export async function listSceneRows(runId: string, c?: Db): Promise<SceneRow[]> {
  const { rows } = await db(c).query<SceneRow>(
    "SELECT * FROM scenes WHERE run_id = $1 ORDER BY position, scene_id, version",
    [runId]
  );
  return rows;
}

/** The current version of each scene still in the video, in play order. */
export async function liveScenes(runId: string, c?: Db): Promise<SceneRow[]> {
  const { rows } = await db(c).query<SceneRow>(
    `SELECT DISTINCT ON (scene_id) * FROM scenes
     WHERE run_id = $1
     ORDER BY scene_id, version DESC`,
    [runId]
  );
  return rows
    .filter((r) => r.status !== "superseded" && r.status !== "removed")
    .sort((a, b) => a.position - b.position);
}

export async function latestVersion(runId: string, sceneId: string, c?: Db): Promise<SceneRow | null> {
  const { rows } = await db(c).query<SceneRow>(
    "SELECT * FROM scenes WHERE run_id = $1 AND scene_id = $2 ORDER BY version DESC LIMIT 1",
    [runId, sceneId]
  );
  return rows[0] ?? null;
}

type SceneUpdate = Partial<{
  status: SceneStatus; seconds: number | null; audio_path: string | null; audio_seconds: number | null;
  code_path: string | null; clean_code_path: string | null; clip_path: string | null; clip_seconds: number | null;
  timeline: unknown; thumb_path: string | null; frames: string[] | null; qa: unknown;
  pending_fix: SceneRow["pending_fix"]; note: string | null; spec: SceneSpec; route: SceneRoute; patches: number;
  narration_beats: NarrationBeat[] | null; voice_source: SceneRow["voice_source"];
}>;

const JSON_COLUMNS = new Set(["timeline", "frames", "qa", "pending_fix", "spec", "narration_beats"]);

export async function updateScene(runId: string, sceneId: string, version: number, fields: SceneUpdate, c?: Db): Promise<void> {
  const keys = Object.keys(fields) as Array<keyof SceneUpdate>;
  if (keys.length === 0) return;
  const sets = keys.map((k, i) => `${k} = $${i + 4}`).join(", ");
  const values = keys.map((k) => {
    const v = fields[k];
    return JSON_COLUMNS.has(k) && v !== null && v !== undefined ? JSON.stringify(v) : v;
  });
  await db(c).query(
    `UPDATE scenes SET ${sets}, updated_at = now() WHERE run_id = $1 AND scene_id = $2 AND version = $3`,
    [runId, sceneId, version, ...values]
  );
}

export async function addSceneHistory(runId: string, sceneId: string, version: number,
  entry: Omit<SceneHistoryEntry, "at" | "version">, c?: Db): Promise<void> {
  const e: SceneHistoryEntry = { at: new Date().toISOString(), version, ...entry, summary: entry.summary.slice(0, 600) };
  await db(c).query(
    `UPDATE scenes SET history = history || $4::jsonb, updated_at = now()
     WHERE run_id = $1 AND scene_id = $2 AND version = $3`,
    [runId, sceneId, version, JSON.stringify([e])]
  );
}

/** History of every version of a scene (the supervisor's dossier). */
export async function sceneHistory(runId: string, sceneId: string, c?: Db): Promise<SceneHistoryEntry[]> {
  const { rows } = await db(c).query<{ history: SceneHistoryEntry[] }>(
    "SELECT history FROM scenes WHERE run_id = $1 AND scene_id ~ ('^' || $2 || '[a-c]?$') ORDER BY version",
    [runId, sceneId]
  );
  return rows.flatMap((r) => r.history);
}

// ---- runs -----------------------------------------------------------------------------

export async function setBrief(runId: string, brief: Brief, c?: Db): Promise<void> {
  await db(c).query("UPDATE runs SET brief = $2 WHERE run_id = $1", [runId, JSON.stringify(brief)]);
}

export async function getRunRow(runId: string, c?: Db): Promise<{
  run_id: string; input: unknown; brief: Brief | null; stage: string | null; plan_version: number | null;
  supervisor_calls: number; kind: string; artifacts: Record<string, string | undefined>; status: string;
}> {
  const { rows } = await db(c).query("SELECT * FROM runs WHERE run_id = $1", [runId]);
  if (!rows[0]) throw new Error(`Run ${runId} not found.`);
  return rows[0];
}

export async function bumpSupervisorCalls(runId: string, c?: Db): Promise<number> {
  const { rows } = await db(c).query<{ n: number }>(
    "UPDATE runs SET supervisor_calls = supervisor_calls + 1 WHERE run_id = $1 RETURNING supervisor_calls AS n",
    [runId]
  );
  return rows[0]?.n ?? 0;
}

// ---- plans ----------------------------------------------------------------------------

export interface PlanRow {
  run_id: string;
  version: number;
  plan: Plan;
  estimate_usd: string;
  source: "planner" | "user" | "refine";
  feedback: string | null;
  status: "draft" | "approved" | "superseded" | "discarded";
  created_at: Date;
  approved_at: Date | null;
}

export async function insertPlan(runId: string, plan: Plan, source: PlanRow["source"], estimateUsd: number,
  feedback: string | null, c?: Db): Promise<number> {
  const d = db(c);
  await d.query("UPDATE plans SET status = 'superseded' WHERE run_id = $1 AND status = 'draft'", [runId]);
  const { rows } = await d.query<{ version: number }>(
    `INSERT INTO plans (run_id, version, plan, estimate_usd, source, feedback)
     VALUES ($1, coalesce((SELECT max(version) FROM plans WHERE run_id = $1), 0) + 1, $2, $3, $4, $5)
     RETURNING version`,
    [runId, JSON.stringify(plan), estimateUsd, source, feedback]
  );
  const version = rows[0]!.version;
  await d.query("UPDATE runs SET plan_version = $2 WHERE run_id = $1", [runId, version]);
  return version;
}

export async function getPlan(runId: string, version?: number | null, c?: Db): Promise<PlanRow | null> {
  const { rows } = version
    ? await db(c).query<PlanRow>("SELECT * FROM plans WHERE run_id = $1 AND version = $2", [runId, version])
    : await db(c).query<PlanRow>("SELECT * FROM plans WHERE run_id = $1 ORDER BY version DESC LIMIT 1", [runId]);
  return rows[0] ?? null;
}

export async function listPlans(runId: string, c?: Db): Promise<PlanRow[]> {
  const { rows } = await db(c).query<PlanRow>("SELECT * FROM plans WHERE run_id = $1 ORDER BY version", [runId]);
  return rows;
}

export async function approvePlanRow(runId: string, version: number, c?: Db): Promise<void> {
  await db(c).query(
    "UPDATE plans SET status = 'approved', approved_at = now() WHERE run_id = $1 AND version = $2",
    [runId, version]
  );
}

// ---- questions ------------------------------------------------------------------------

export interface QuestionRow {
  run_id: string;
  round: number;
  questions: IntakeQuestion[];
  answers: Record<string, string> | null;
  asked_at: Date;
  answered_at: Date | null;
}

export async function insertQuestions(runId: string, questions: IntakeQuestion[], c?: Db): Promise<number> {
  const { rows } = await db(c).query<{ round: number }>(
    `INSERT INTO questions (run_id, round, questions)
     VALUES ($1, coalesce((SELECT max(round) FROM questions WHERE run_id = $1), 0) + 1, $2)
     RETURNING round`,
    [runId, JSON.stringify(questions)]
  );
  return rows[0]!.round;
}

export async function listQuestions(runId: string, c?: Db): Promise<QuestionRow[]> {
  const { rows } = await db(c).query<QuestionRow>("SELECT * FROM questions WHERE run_id = $1 ORDER BY round", [runId]);
  return rows;
}

export async function saveAnswers(runId: string, round: number, answers: Record<string, string>, c?: Db): Promise<boolean> {
  const res = await db(c).query(
    "UPDATE questions SET answers = $3, answered_at = now() WHERE run_id = $1 AND round = $2 AND answers IS NULL",
    [runId, round, JSON.stringify(answers)]
  );
  return (res.rowCount ?? 0) > 0;
}

// ---- fix memory -------------------------------------------------------------------------

export interface FixMemoryRow {
  signature: string;
  error_class: string;
  change: string;
  success_count: number;
}

let trigramAvailable: boolean | null = null;

async function hasTrigram(c?: Db): Promise<boolean> {
  if (trigramAvailable === null) {
    const { rows } = await db(c).query("SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'");
    trigramAvailable = rows.length > 0;
  }
  return trigramAvailable;
}

/** Up to `limit` past fixes for this error: exact signature first, then similar ones. */
export async function findFixes(signature: string, limit = 3, c?: Db): Promise<FixMemoryRow[]> {
  const d = db(c);
  const exact = await d.query<FixMemoryRow>(
    "SELECT signature, error_class, change, success_count FROM fix_memory WHERE signature = $1",
    [signature]
  );
  if (exact.rows.length >= limit) return exact.rows.slice(0, limit);
  let similar: FixMemoryRow[] = [];
  if (await hasTrigram(c)) {
    const r = await d.query<FixMemoryRow>(
      `SELECT signature, error_class, change, success_count FROM fix_memory
       WHERE signature <> $1 AND similarity(signature, $1) > 0.6
       ORDER BY similarity(signature, $1) DESC, success_count DESC LIMIT $2`,
      [signature, limit]
    );
    similar = r.rows;
  } else {
    const prefix = signature.split(":")[0] ?? signature;
    const r = await d.query<FixMemoryRow>(
      `SELECT signature, error_class, change, success_count FROM fix_memory
       WHERE signature <> $1 AND signature LIKE $2 ORDER BY success_count DESC LIMIT $3`,
      [signature, `${prefix}:%`, limit]
    );
    similar = r.rows;
  }
  return [...exact.rows, ...similar].slice(0, limit);
}

export async function recordFix(signature: string, errorClass: string, change: string, c?: Db): Promise<void> {
  await db(c).query(
    `INSERT INTO fix_memory (signature, error_class, change) VALUES ($1, $2, $3)
     ON CONFLICT (signature) DO UPDATE SET success_count = fix_memory.success_count + 1,
       change = CASE WHEN length(EXCLUDED.change) > 0 THEN EXCLUDED.change ELSE fix_memory.change END,
       last_used_at = now()`,
    [signature, errorClass, change.slice(0, 1500)]
  );
}

/** Signatures seen fixed in at least `min` runs: candidates for the knowledge pack's pitfalls. */
export async function fixPromotionCandidates(min = 5, c?: Db): Promise<FixMemoryRow[]> {
  const { rows } = await db(c).query<FixMemoryRow>(
    "SELECT signature, error_class, change, success_count FROM fix_memory WHERE success_count >= $1 ORDER BY success_count DESC",
    [min]
  );
  return rows;
}
