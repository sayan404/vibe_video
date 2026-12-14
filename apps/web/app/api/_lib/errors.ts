import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { RunBusyError, RunNotFoundError } from "../../../../../services/pipeline/export";
import { DatabaseNotConfiguredError } from "../../../../../services/db/pool";
import { StageError } from "../../../../../services/studio/runs";
import { NothingToShareError } from "../../../../../services/delivery/videos";
import { AccessError } from "../../../../../services/auth/access";
import { PaymentError } from "../../../../../services/billing/upi";

/** Maps pipeline errors to HTTP responses. Folders starting with "_" are not routes. */
export function errorResponse(error: unknown, context: string): NextResponse {
  if (error instanceof AccessError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof PaymentError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof RunNotFoundError) {
    return NextResponse.json({ error: error.message }, { status: 404 });
  }
  if (error instanceof RunBusyError) {
    return NextResponse.json({ error: error.message }, { status: 409 });
  }
  if (error instanceof NothingToShareError) {
    return NextResponse.json({ error: error.message }, { status: 409 });
  }
  if (error instanceof StageError) {
    return NextResponse.json({ error: error.message, stage: error.stage }, { status: 409 });
  }
  if (error instanceof DatabaseNotConfiguredError) {
    return NextResponse.json({ error: error.message }, { status: 503 });
  }
  if (error instanceof ZodError) {
    return NextResponse.json({ error: "Invalid input", issues: error.issues }, { status: 400 });
  }
  console.error(`[API] ${context} failed:`, error);
  return NextResponse.json(
    { error: error instanceof Error ? error.message : "Internal Server Error" },
    { status: 500 }
  );
}
