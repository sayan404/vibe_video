import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * npm run worker      -> a standalone pipeline worker (instead of, or next to, the
 *                        one inside the web server). Stops gracefully on SIGTERM / SIGINT.
 * npm run db:migrate  -> applies database migrations and imports old runs, then exits.
 *
 * Reads apps/web/.env (same settings as the web app) unless the variables are already set.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const envFile = path.join(repoRoot, "apps", "web", ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const command = process.argv[2];

if (command === "migrate") {
  const { ensureDatabaseReady } = await import("../pipeline/export.js");
  const { closePool } = await import("../db/pool.js");
  await ensureDatabaseReady();
  await closePool();
  console.log("[DB] up to date.");
} else if (command === "worker") {
  const { startPipelineWorker } = await import("./worker.js");
  const { closePool } = await import("../db/pool.js");
  // A standalone worker can't be woken by the web server, so it also polls when idle.
  const idlePollMs = Number(process.env.VV_WORKER_IDLE_POLL_MS) || 5_000;
  const worker = await startPipelineWorker({ idlePollMs });
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[Worker] ${signal}: finishing running steps (up to 60 s)...`);
    await worker.stop(60_000);
    await closePool();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
} else {
  console.error("Usage: tsx services/orchestrator/cli.ts <worker|migrate>");
  process.exit(1);
}
