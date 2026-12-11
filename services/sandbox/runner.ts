import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * SandboxRunner: the only way the pipeline runs anything that touches AI-generated
 * code or media (Manim renders, ffmpeg, ffprobe).
 *
 * Modes (VV_SANDBOX_MODE):
 * - "local" (default): runs the tool directly on this machine with a secret-stripped
 *   environment and a timeout. For development (e.g. Windows). No resource limits.
 * - "docker": one container per session (a run directory), reused for every job of
 *   that run. The container has no network, no secrets, CPU / memory / process caps,
 *   a read-only root filesystem, a non-root user and all capabilities dropped. Only
 *   the session directory is mounted (at /work), so new code written there by the AI
 *   is picked up by the next job without a new container.
 *
 * Container lifecycle (docker mode):
 * - First job of a session: `docker run -d` a container that idles until jobs arrive.
 * - Every job: `docker exec` inside it, with an in-container time limit.
 * - Stopped (idle stop, crash, host restart): `docker start` the same container.
 * - Recreated only when the render image changed (e.g. after `npm run sandbox:build`).
 * - Idle for VV_SANDBOX_IDLE_MS (default 10 min): stopped. Idle for
 *   VV_SANDBOX_REMOVE_MS (default 24 h): removed.
 *
 * Sessions: a job's session is the run directory it belongs to (the first folder
 * under a root registered with registerSandboxSessionRoot), else its workDir.
 * Different runs never share a container.
 *
 * At most VV_SANDBOX_SLOTS jobs run at once per process (default 2); extra jobs wait.
 */

export type SandboxTool = "render" | "ffmpeg" | "ffprobe";

/** A path on the host; translated to the matching path inside the sandbox. */
export interface HostPath {
  hostPath: string;
}

export function hostPath(p: string): HostPath {
  return { hostPath: p };
}

export interface SandboxJob {
  tool: SandboxTool;
  args: Array<string | HostPath>;
  /** Host directory the job may access. Every HostPath must be inside it. */
  workDir: string;
  timeoutMs: number;
  /** Short label for logs. */
  label?: string;
}

export interface SandboxResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export class SandboxPathError extends Error {
  constructor(p: string, workDir: string) {
    super(`Sandbox path ${p} is outside the job directory ${workDir}.`);
    this.name = "SandboxPathError";
  }
}

const CONTAINER_WORKDIR = "/work";
const CONTAINER_ENTRYPOINT = "/opt/vv/render_entrypoint.py";
const CONTAINER_LABEL = "vv.sandbox=session";
const MAX_STDOUT_BYTES = 64 * 1024 * 1024; // frames are piped through stdout
const MAX_STDERR_CHARS = 2 * 1024 * 1024;
/** Extra time the host waits past a job's own in-container limit before killing the container. */
const HOST_GRACE_MS = 15_000;
/** Exit code of GNU `timeout` when the time limit was hit. */
const TIMEOUT_EXIT_CODE = 124;

const SECRET_ENV_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION|DATABASE_URL|DSN)/i;

/**
 * Environment for local-mode jobs: everything except variables that look like
 * secrets, because the rendered script is AI-generated.
 */
export function buildRenderEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (SECRET_ENV_PATTERN.test(k)) continue;
    env[k] = v;
  }
  env.PYTHONUTF8 = "1";
  return env as NodeJS.ProcessEnv;
}

export interface DockerLimits {
  image: string;
  cpus: string;
  memory: string;
  pids: number;
  tmpfsSize: string;
  user: string;
  runtime?: string;
}

export function dockerLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): DockerLimits {
  return {
    image: env.VV_SANDBOX_IMAGE || "vibe-video-render:latest",
    cpus: env.VV_SANDBOX_CPUS || "1.5",
    memory: env.VV_SANDBOX_MEMORY || "6g",
    pids: Number(env.VV_SANDBOX_PIDS) || 256,
    tmpfsSize: env.VV_SANDBOX_TMPFS || "1g",
    user: env.VV_SANDBOX_USER || "10001:10001",
    runtime: env.VV_SANDBOX_RUNTIME || undefined,
  };
}

function msFromEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Maps a host path to its path under /work, where `mountRoot` is mounted. The path
 * must be inside `workDir` (the job's own directory, itself inside mountRoot).
 */
export function toContainerPath(p: string, workDir: string, mountRoot: string = workDir): string {
  const abs = path.resolve(p);
  const root = path.resolve(workDir);
  if (!isInside(abs, root)) throw new SandboxPathError(abs, root);
  const mount = path.resolve(mountRoot);
  if (!isInside(abs, mount)) throw new SandboxPathError(abs, mount);
  const rel = path.relative(mount, abs).split(path.sep).join("/");
  return rel ? `${CONTAINER_WORKDIR}/${rel}` : CONTAINER_WORKDIR;
}

// ---- sessions ------------------------------------------------------------------

const sessionRoots = new Set<string>();

/** Windows paths are case-insensitive; elsewhere case matters. */
function pathKey(p: string): string {
  const abs = path.resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/**
 * Declares a folder whose direct children are sessions (e.g. runs/): every job whose
 * workDir is under runs/<id>/ shares the container of runs/<id>.
 */
export function registerSandboxSessionRoot(dir: string): void {
  sessionRoots.add(path.resolve(dir));
}

/** The session directory (container mount) a job belongs to. */
export function sessionDirFor(workDir: string): string {
  const abs = path.resolve(workDir);
  for (const root of sessionRoots) {
    const rel = path.relative(root, abs);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return path.join(root, rel.split(path.sep)[0]);
    }
  }
  return abs;
}

/** Deterministic container name for a session, so a restarted app finds it again. */
export function containerNameFor(sessionDir: string): string {
  const abs = path.resolve(sessionDir);
  const hash = createHash("sha256").update(pathKey(abs)).digest("hex").slice(0, 12);
  const base = path.basename(abs).replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 40) || "session";
  return `vv-run-${base}-${hash}`;
}

/** `docker run -d ...` for a session's long-lived container (exported for tests). */
export function buildSessionContainerArgs(sessionDir: string, containerName: string, limits: DockerLimits): string[] {
  return [
    "run",
    "--detach",
    "--init", // reaps zombies and forwards signals
    "--name", containerName,
    "--label", CONTAINER_LABEL,
    "--label", `vv.session.dir=${path.resolve(sessionDir)}`,
    "--network", "none",
    "--cpus", limits.cpus,
    "--memory", limits.memory,
    "--memory-swap", limits.memory, // no swap beyond the memory cap
    "--pids-limit", String(limits.pids),
    "--read-only",
    "--tmpfs", `/tmp:rw,size=${limits.tmpfsSize},mode=1777`,
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--user", limits.user,
    ...(limits.runtime ? ["--runtime", limits.runtime] : []),
    "--env", "HOME=/tmp",
    "--env", "XDG_CACHE_HOME=/tmp/.cache",
    "--env", "MPLCONFIGDIR=/tmp/matplotlib",
    "--env", "PYTHONUTF8=1",
    "--env", "PYTHONIOENCODING=utf-8",
    "--mount", `type=bind,source=${path.resolve(sessionDir)},target=${CONTAINER_WORKDIR}`,
    "--workdir", CONTAINER_WORKDIR,
    "--entrypoint", "sleep",
    limits.image,
    "infinity",
  ];
}

/** `docker exec ...` for one job inside its session container (exported for tests). */
export function buildExecArgs(job: SandboxJob, sessionDir: string, containerName: string): string[] {
  const workDir = path.resolve(job.workDir);
  const toolArgs = job.args.map((a) =>
    typeof a === "string" ? a : toContainerPath(a.hostPath, workDir, sessionDir)
  );
  const command = job.tool === "render" ? ["python", CONTAINER_ENTRYPOINT, ...toolArgs] : [job.tool, ...toolArgs];
  const seconds = Math.max(1, Math.ceil(job.timeoutMs / 1000));
  return [
    "exec",
    "--workdir", toContainerPath(workDir, workDir, sessionDir),
    containerName,
    // In-container limit: TERM the job's whole process group, KILL 5 s later.
    "timeout", "--kill-after=5s", `${seconds}s`,
    ...command,
  ];
}

interface Session {
  dir: string;
  name: string;
  /** Serializes create / start / recreate for this session. */
  lock: Promise<unknown>;
  active: number;
  idleTimer?: NodeJS.Timeout;
  removeTimer?: NodeJS.Timeout;
}

const sessions = new Map<string, Session>();

function getSession(dir: string): Session {
  const key = pathKey(dir);
  let s = sessions.get(key);
  if (!s) {
    s = { dir: path.resolve(dir), name: containerNameFor(dir), lock: Promise.resolve(), active: 0 };
    sessions.set(key, s);
  }
  return s;
}

function dockerBin(): string {
  return process.env.DOCKER_BIN || "docker";
}

async function docker(args: string[], timeoutMs = 60_000): Promise<SandboxResult> {
  return execute(dockerBin(), args, { timeoutMs });
}

/** Makes sure the session's container exists, runs the current image, and is running. */
async function ensureContainer(session: Session, limits: DockerLimits): Promise<void> {
  const run = async () => {
    const [container, image] = await Promise.all([
      docker(["container", "inspect", "--format", "{{.State.Status}} {{.Image}}", session.name]),
      docker(["image", "inspect", "--format", "{{.Id}}", limits.image]),
    ]);
    if (image.exitCode !== 0) {
      throw new Error(`[Sandbox] image ${limits.image} not found; run \`npm run sandbox:build\`. ${image.stderr.trim()}`);
    }
    const imageId = image.stdout.toString().trim();

    if (container.exitCode === 0) {
      const [status, containerImage] = container.stdout.toString().trim().split(" ");
      if (containerImage !== imageId) {
        console.log(`[Sandbox] image changed; recreating ${session.name}.`);
        await docker(["rm", "--force", session.name]);
      } else if (status === "running") {
        return;
      } else {
        const started = await docker(["start", session.name]);
        if (started.exitCode === 0) {
          console.log(`[Sandbox] restarted ${session.name}.`);
          return;
        }
        console.warn(`[Sandbox] could not restart ${session.name}; recreating. ${started.stderr.trim()}`);
        await docker(["rm", "--force", session.name]);
      }
    }

    const created = await docker(buildSessionContainerArgs(session.dir, session.name, limits));
    if (created.exitCode !== 0) {
      throw new Error(`[Sandbox] could not create ${session.name}: ${created.stderr.trim()}`);
    }
    console.log(`[Sandbox] created ${session.name} for ${session.dir}.`);
  };
  await withSessionLock(session, run);
}

/** Runs container lifecycle steps of one session one at a time. */
function withSessionLock<T>(session: Session, fn: () => Promise<T>): Promise<T> {
  const next = session.lock.then(fn, fn);
  session.lock = next.catch(() => undefined);
  return next;
}

function clearIdleTimers(session: Session): void {
  if (session.idleTimer) clearTimeout(session.idleTimer);
  if (session.removeTimer) clearTimeout(session.removeTimer);
  session.idleTimer = session.removeTimer = undefined;
}

function scheduleIdle(session: Session): void {
  clearIdleTimers(session);
  session.idleTimer = setTimeout(() => {
    // Under the lock, so a job arriving meanwhile waits and then restarts the container.
    void withSessionLock(session, async () => {
      if (session.active === 0) await docker(["stop", "--time", "2", session.name]);
    });
  }, msFromEnv("VV_SANDBOX_IDLE_MS", 10 * 60 * 1000));
  session.removeTimer = setTimeout(() => {
    if (session.active > 0) return;
    void removeSessionSandbox(session.dir);
  }, msFromEnv("VV_SANDBOX_REMOVE_MS", 24 * 60 * 60 * 1000));
  session.idleTimer.unref();
  session.removeTimer.unref();
}

/** Removes a session's container (e.g. when its run is deleted). */
export async function removeSessionSandbox(sessionDir: string): Promise<void> {
  const session = getSession(sessionDir);
  clearIdleTimers(session);
  sessions.delete(pathKey(sessionDir));
  await withSessionLock(session, () => docker(["rm", "--force", session.name]));
}

let swept = false;

/**
 * Once per process: containers left by an earlier process get the normal idle
 * schedule, so they are stopped and later removed even if no job comes for them.
 */
async function adoptOrphans(): Promise<void> {
  if (swept) return;
  swept = true;
  const list = await docker([
    "ps", "--all", "--filter", `label=${CONTAINER_LABEL}`,
    "--format", '{{.Names}}\t{{.Label "vv.session.dir"}}',
  ]);
  if (list.exitCode !== 0) return;
  for (const line of list.stdout.toString().split("\n")) {
    const [name, dir] = line.trim().split("\t");
    if (!name || !dir) continue;
    const session = getSession(dir);
    if (session.name === name && session.active === 0 && !session.idleTimer) scheduleIdle(session);
  }
}

// ---- local mode ----------------------------------------------------------------

function localCommand(job: SandboxJob): { cmd: string; args: string[] } {
  const workDir = path.resolve(job.workDir);
  const args = job.args.map((a) => {
    if (typeof a === "string") return a;
    toContainerPath(a.hostPath, workDir); // same path check as docker mode
    return path.resolve(a.hostPath);
  });
  if (job.tool === "render") {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    const entrypoint = path.join(repoRoot, "python", "manim_renderer", "render_entrypoint.py");
    return { cmd: process.env.PYTHON || "python", args: [entrypoint, ...args] };
  }
  return { cmd: job.tool, args };
}

// ---- concurrency slots -------------------------------------------------------

function slotCount(): number {
  const n = Number(process.env.VV_SANDBOX_SLOTS);
  return Number.isInteger(n) && n > 0 ? n : 2;
}

let running = 0;
const waiting: Array<() => void> = [];

async function acquireSlot(): Promise<void> {
  if (running < slotCount()) {
    running++;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function releaseSlot(): void {
  const next = waiting.shift();
  if (next) next(); // hand the slot over directly
  else running--;
}

// ---- execution ---------------------------------------------------------------

export function sandboxMode(): "local" | "docker" {
  return process.env.VV_SANDBOX_MODE === "docker" ? "docker" : "local";
}

function execute(
  cmd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; timeoutMs: number; onTimeout?: () => void; cwd?: string }
): Promise<SandboxResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"], env: opts.env, cwd: opts.cwd, windowsHide: true,
    });
    const out: Buffer[] = [];
    let outBytes = 0;
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout: Buffer.concat(out), stderr, timedOut, durationMs: Date.now() - started });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      opts.onTimeout?.();
      child.kill("SIGKILL");
    }, opts.timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      if (outBytes < MAX_STDOUT_BYTES) {
        out.push(d);
        outBytes += d.length;
      }
    });
    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (d: string) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += d;
    });
    child.on("error", (err) => {
      stderr += `\n[sandbox] failed to start ${cmd}: ${err.message}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

async function runInDocker(job: SandboxJob, label: string): Promise<SandboxResult> {
  const limits = dockerLimitsFromEnv();
  const session = getSession(sessionDirFor(job.workDir));
  // Build (and path-check) the command before touching docker.
  const execArgs = buildExecArgs(job, session.dir, session.name);

  session.active++;
  clearIdleTimers(session);
  try {
    void adoptOrphans().catch(() => undefined);
    await ensureContainer(session, limits);

    const result = await execute(dockerBin(), execArgs, {
      timeoutMs: job.timeoutMs + HOST_GRACE_MS,
      // Backstop if the in-container limit did not end the job: kill the container.
      // The next job of this session starts it again.
      onTimeout: () => void docker(["kill", session.name]),
    });
    if (result.exitCode === TIMEOUT_EXIT_CODE || (result.exitCode === 137 && result.durationMs >= job.timeoutMs)) {
      result.timedOut = true;
    }
    if (result.timedOut) console.warn(`[Sandbox:${label}] timed out after ${job.timeoutMs}ms in ${session.name}.`);
    return result;
  } finally {
    session.active--;
    if (session.active === 0) scheduleIdle(session);
  }
}

export async function runInSandbox(job: SandboxJob): Promise<SandboxResult> {
  const label = job.label ?? job.tool;
  await acquireSlot();
  try {
    if (sandboxMode() === "docker") return await runInDocker(job, label);

    const { cmd, args } = localCommand(job);
    // Same working directory as in docker mode (the job's workDir), so relative paths agree.
    const result = await execute(cmd, args, {
      env: buildRenderEnv(), timeoutMs: job.timeoutMs, cwd: path.resolve(job.workDir),
    });
    if (result.timedOut) console.warn(`[Sandbox:${label}] timed out after ${job.timeoutMs}ms; process killed.`);
    return result;
  } finally {
    releaseSlot();
  }
}

/** Runs a job and throws with stderr context unless it exits 0. */
export async function runInSandboxOrThrow(job: SandboxJob): Promise<SandboxResult> {
  const result = await runInSandbox(job);
  if (result.timedOut) throw new Error(`[Sandbox:${job.label ?? job.tool}] timed out after ${job.timeoutMs}ms`);
  if (result.exitCode !== 0) {
    throw new Error(
      `[Sandbox:${job.label ?? job.tool}] exited with ${result.exitCode}: ${result.stderr.slice(-1500)}`
    );
  }
  return result;
}
