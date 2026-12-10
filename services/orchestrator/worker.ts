import { PipelineWorker, type WorkerOptions } from "./executor.js";

/**
 * Starts this process's pipeline worker (once). Used by the web server at startup
 * (apps/web/instrumentation.ts) and by the standalone worker (npm run worker).
 */
export async function startPipelineWorker(overrides: Partial<WorkerOptions> = {}): Promise<PipelineWorker> {
  const g = globalThis as { __vvPipelineWorker?: Promise<PipelineWorker> };
  g.__vvPipelineWorker ??= (async () => {
    const { ensureDatabaseReady, PIPELINE_HANDLERS } = await import("../pipeline/export.js");
    await ensureDatabaseReady();
    const worker = new PipelineWorker({ handlers: PIPELINE_HANDLERS, ...overrides });
    worker.start();
    return worker;
  })().catch((e) => {
    g.__vvPipelineWorker = undefined;
    throw e;
  });
  return await g.__vvPipelineWorker;
}
