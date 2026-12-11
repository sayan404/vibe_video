import { NextResponse } from "next/server";
import { z } from "zod";
import {
  answerQuestions, approvePlan, refineRun, regeneratePlan, savePlanEdits, stopRun,
} from "../../../../../../../services/studio/runs";
import { errorResponse } from "../../../_lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Answers = z.object({ answers: z.record(z.string(), z.string().max(500)) });
const Text = z.object({ text: z.string().max(2000) });

/**
 * Actions on a planned run: answer | plan (save edits) | regenerate | approve |
 * cancel | discard | refine. Each checks the run's stage and answers 409 otherwise.
 */
export async function POST(req: Request, { params }: { params: Promise<{ runId: string; action: string }> }) {
  try {
    const { runId, action } = await params;
    const body = await req.json().catch(() => ({}));
    switch (action) {
      case "answer":
        await answerQuestions(runId, Answers.parse(body).answers);
        return NextResponse.json({ ok: true });
      case "plan":
        return NextResponse.json(await savePlanEdits(runId, body));
      case "regenerate":
        await regeneratePlan(runId, Text.parse(body).text);
        return NextResponse.json({ ok: true });
      case "approve":
        await approvePlan(runId);
        return NextResponse.json({ ok: true });
      case "cancel":
        await stopRun(runId, "CANCELLED");
        return NextResponse.json({ ok: true });
      case "discard":
        await stopRun(runId, "DISCARDED");
        return NextResponse.json({ ok: true });
      case "refine":
        await refineRun(runId, Text.parse(body).text);
        return NextResponse.json({ ok: true });
      default:
        return NextResponse.json({ error: `Unknown action ${action}` }, { status: 404 });
    }
  } catch (error) {
    return errorResponse(error, "Planned run action");
  }
}
