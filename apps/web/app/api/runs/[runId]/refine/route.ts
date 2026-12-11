import { NextResponse } from "next/server";
import { runRefinement } from "../../../../../../../services/pipeline/export";
import { errorResponse } from "../../../_lib/errors";
import { requireAdmin } from "../../../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_PROMPT_CHARS = 2000;

export async function POST(
    req: Request,
    { params }: { params: Promise<{ runId: string }> }
) {
    try {
    await requireAdmin(req);
        const { runId } = await params;
        const body = await req.json().catch(() => null);
        const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";

        if (!prompt) {
            return NextResponse.json({ error: "Prompt is required" }, { status: 400 });
        }
        if (prompt.length > MAX_PROMPT_CHARS) {
            return NextResponse.json(
                { error: `Prompt is too long (max ${MAX_PROMPT_CHARS} characters)` },
                { status: 400 }
            );
        }

        const state = await runRefinement(runId, prompt);
        return NextResponse.json({ run: state });
    } catch (error) {
        return errorResponse(error, "Refinement");
    }
}
