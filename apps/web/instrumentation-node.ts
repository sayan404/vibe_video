// Node.js-only part of instrumentation.ts (database + pipeline worker).
import { startPipelineWorker } from "../../services/orchestrator/worker";

export async function startWorkerInWebServer(): Promise<void> {
  if (process.env.VV_WORKER_IN_WEB === "0") return; // runs as its own process (npm run worker)
  if (!process.env.DATABASE_URL) {
    console.warn("[Worker] DATABASE_URL is not set; the pipeline worker is not running.");
    return;
  }
  try {
    await startPipelineWorker();
  } catch (e) {
    console.error("[Worker] failed to start:", e instanceof Error ? e.message : e);
  }
}
