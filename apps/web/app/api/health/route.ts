import { NextResponse } from "next/server";
import { getPool } from "../../../../../services/db/pool";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Uptime check: the database answers and the pipeline worker is running in this server. */
export async function GET() {
  const started = Date.now();
  let db = false;
  try {
    await getPool().query("SELECT 1");
    db = true;
  } catch {
    db = false;
  }
  const workers = (globalThis as { __vvWorkers?: Set<unknown> }).__vvWorkers?.size ?? 0;
  const workerExpected = process.env.VV_WORKER_IN_WEB !== "0";
  const ok = db && (!workerExpected || workers > 0);
  return NextResponse.json(
    { ok, db, workers, ms: Date.now() - started, version: process.env.VV_VERSION ?? null },
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } }
  );
}
