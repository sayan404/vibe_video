/**
 * Runs once when the Next.js server starts: starts the pipeline worker inside the
 * web server, so `npm run dev` is all you need. Set VV_WORKER_IN_WEB=0 to run the
 * worker separately instead (npm run worker).
 *
 * The import must stay inside this `if`: Next.js also compiles this file for the
 * Edge runtime, and only an import inside the NEXT_RUNTIME check is left out there.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startWorkerInWebServer } = await import("./instrumentation-node");
    await startWorkerInWebServer();
  }
}
