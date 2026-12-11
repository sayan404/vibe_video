import { PipelineWorker, type WorkerOptions } from "./executor.js";

/**
 * Starts this process's pipeline worker (once). Used by the web server at startup
 * (apps/web/instrumentation.ts) and by the standalone worker (npm run worker).
 */
export async function startPipelineWorker(overrides: Partial<WorkerOptions> = {}): Promise<PipelineWorker> {
  const g = globalThis as { __vvPipelineWorker?: Promise<PipelineWorker> };
  g.__vvPipelineWorker ??= (async () => {
    const { ensureDatabaseReady, PIPELINE_HANDLERS } = await import("../pipeline/export.js");
    const { STUDIO_HANDLERS } = await import("../studio/handlers.js");
    await ensureDatabaseReady();
    // Legacy runs (fixed phase chain) and planned runs (milestone 5) share the queue.
    const worker = new PipelineWorker({ handlers: { ...PIPELINE_HANDLERS, ...STUDIO_HANDLERS }, ...overrides });
    worker.start();
    // Emails (video ready / failed) from the outbox, in the same process.
    if (process.env.VV_NOTIFIER !== "0") {
      const { startNotifier } = await import("../delivery/notifier.js");
      startNotifier();
    }
    return worker;
  })().catch((e) => {
    g.__vvPipelineWorker = undefined;
    throw e;
  });
  return await g.__vvPipelineWorker;
}
