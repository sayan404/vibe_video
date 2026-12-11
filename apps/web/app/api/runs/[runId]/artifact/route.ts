import { readFile } from "fs/promises";
import { NextResponse } from "next/server";
import { loadRunState } from "../../../../../../../services/pipeline/export";
import { errorResponse } from "../../../_lib/errors";
import { requireAdmin } from "../../../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Only text artifacts can be fetched here; binary media goes through /video.
const TEXT_ARTIFACT_KEYS = new Set([
    "researchJson",
    "storyboardJson",
    "complexSnippetsJson",
    "manimCodePath",
    "renderMetadataJson",
    "critiqueJson",
    "iterationJson",
    "finalManimCodePath",
    "voiceoverScriptPath",
    "readmePath",
]);

export async function GET(
    request: Request,
    { params }: { params: Promise<{ runId: string }> }
) {
    try {
    await requireAdmin(request);
        const { runId } = await params;
        const key = new URL(request.url).searchParams.get("key");

        if (!key || !TEXT_ARTIFACT_KEYS.has(key)) {
            return NextResponse.json({ error: "Missing or unknown artifact key" }, { status: 400 });
        }

        const state = await loadRunState(runId);
        const filePath = (state.artifacts as Record<string, string | undefined>)[key];

        if (!filePath) {
            return NextResponse.json(
                { error: `Artifact "${key}" not found for this run` },
                { status: 404 }
            );
        }

        const content = await readFile(filePath, "utf-8");
        const contentType = filePath.endsWith(".json")
            ? "application/json"
            : "text/plain; charset=utf-8";

        return new NextResponse(content, { headers: { "Content-Type": contentType } });
    } catch (error) {
        return errorResponse(error, "Serve artifact");
    }
}
