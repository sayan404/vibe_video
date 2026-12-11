import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { RunNotFoundError } from "../orchestrator/errors.js";
import { registerSandboxSessionRoot } from "../sandbox/runner.js";

/** Same runs/ folder as the legacy pipeline: runs/<runId>/... (one sandbox session per run). */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const RUNS_DIR = path.join(REPO_ROOT, "runs");
registerSandboxSessionRoot(RUNS_DIR);

const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCENE_ID_RE = /^s\d{1,3}[a-c]?$/;

export function runDirOf(runId: string): string {
  if (!RUN_ID_RE.test(runId)) throw new RunNotFoundError(runId);
  return path.join(RUNS_DIR, runId);
}

export function isSceneId(id: string): boolean {
  return SCENE_ID_RE.test(id);
}

/** runs/<runId>/scenes/<sceneId>/v<version>/ */
export function sceneDirOf(runId: string, sceneId: string, version: number): string {
  if (!isSceneId(sceneId)) throw new Error(`Invalid scene id ${sceneId}`);
  return path.join(runDirOf(runId), "scenes", sceneId, `v${version}`);
}

export async function ensureDir(p: string): Promise<string> {
  await mkdir(p, { recursive: true });
  return p;
}

/** Forward slashes, for paths stored in the database and passed to the sandbox. */
export function slash(p: string): string {
  return p.replaceAll("\\", "/");
}

/** Python class name of a scene. */
export function sceneClassName(sceneId: string): string {
  return `Scene_${sceneId}`;
}
