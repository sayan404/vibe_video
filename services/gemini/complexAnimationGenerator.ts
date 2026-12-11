/**
 * Phase 3.5: Complex Animation Generator
 *
 * Purpose: Identify complex scenes from the storyboard and generate standalone
 * Manim animation snippets for them. These snippets are passed as context to
 * Phase 3 to simplify the main code generation.
 *
 * Input:
 * - Storyboard JSON array from Phase 2
 *
 * Output:
 * - Array of { frameId, snippet } for complex scenes
 */

import { generateText, type ClaudeImage, type ImageMediaType } from "../llm/claude.js";
import { z } from "zod";
import { readFile, writeFile } from "node:fs/promises";
import { StoryboardOutputSchema, type StoryboardOutput, type StoryboardFrame } from "../nanobanana/storyboard.js";
import { manimKnowledge } from "../knowledge/index.js";

// Schema for identifying complex scenes
export const ComplexSceneIdentificationSchema = z.object({
    frameId: z.number().int().positive(),
    complexityReason: z.string().min(1),
    suggestedApproach: z.string().min(1)
}).strict();

export type ComplexSceneIdentification = z.infer<typeof ComplexSceneIdentificationSchema>;

// Schema for a generated snippet
export const AnimationSnippetSchema = z.object({
    frameId: z.number().int().positive(),
    sceneTitle: z.string().min(1),
    manimSnippet: z.string().min(1),
    usageNotes: z.string().min(1)
}).strict();

export type AnimationSnippet = z.infer<typeof AnimationSnippetSchema>;

export const ComplexAnimationOutputSchema = z.array(AnimationSnippetSchema);
export type ComplexAnimationOutput = z.infer<typeof ComplexAnimationOutputSchema>;

export interface ComplexAnimationOptions {
    /** Claude model override; defaults to the task model in services/llm/claude.ts. */
    model?: string;
    outputPath?: string;
    signal?: AbortSignal;
    /** Curriculum/audience block (see services/curriculum). */
    context?: string;
}


/**
 * Load an image file and convert to base64 for multimodal input
 */
async function loadImageAsBase64(imagePath: string): Promise<{ data: string; mimeType: ImageMediaType } | null> {
    try {
        const buffer = await readFile(imagePath);
        const data = buffer.toString("base64");

        const ext = imagePath.toLowerCase().split(".").pop();
        let mimeType: ImageMediaType = "image/png";
        if (ext === "jpg" || ext === "jpeg") mimeType = "image/jpeg";
        else if (ext === "webp") mimeType = "image/webp";
        else if (ext === "gif") mimeType = "image/gif";

        return { data, mimeType };
    } catch (e) {
        console.warn(`[ComplexAnimationGenerator] Failed to load image: ${imagePath}`, e);
        return null;
    }
}

function buildSnippetPrompt(frame: StoryboardFrame, context?: string): string {
    return `You are a Manim expert following the scene authoring guide (system prompt). Generate a helper method with the animations for ONE frame of a VVScene.
${context ? `\n${context}\n` : ""}
**FRAME CONTEXT:**
- Frame ID: ${frame.frameId}
- Scene Title: ${frame.sceneTitle}
- Visual Elements: ${frame.visualElements.join(", ")}
- On-Screen Text: ${frame.onScreenText.join(", ") || "(none)"}
- Animation Intent: ${frame.animationIntent}
- Narration: ${frame.voiceoverScript}
- Duration: ${frame.durationSeconds} seconds (narration time)

**REQUIREMENTS:**
1. Output ONLY valid Python Manim code (no markdown, no explanations)
2. Define a method named \`frame_${frame.frameId}(self)\` containing only this frame's animations: no begin_frame/end_frame calls, no final wait or FadeOut (the caller adds them).
3. Incorporate the visual elements and labels described, using vv_components components where they fit.
4. If an image is provided, use it as a layout reference.
5. The animations' run_times should add up to about 80% of ${frame.durationSeconds} seconds, timed to the narration.
6. Use Formula/MathTex with raw-string LaTeX for math, Text for words.
7. Use descriptive variable names.

**OUTPUT FORMAT:**
Return ONLY the Python code for the helper function. No markdown fences.
`;
}

function stripCodeFences(text: string): string {
    const trimmed = text.trim();
    if (!trimmed.startsWith("```")) return trimmed;
    return trimmed.replace(/^```[a-zA-Z0-9_-]*\s*/m, "").replace(/```$/m, "").trim();
}

export async function runComplexAnimationGenerator(
    rawStoryboard: unknown,
    options: ComplexAnimationOptions = {}
): Promise<ComplexAnimationOutput> {
    const storyboard = StoryboardOutputSchema.parse(rawStoryboard);

    const snippets: AnimationSnippet[] = [];

    // Step 2: Generate snippets for EVERY frame
    for (const frame of storyboard) {
        console.log(`[ComplexAnimationGenerator] Generating snippet for Frame ${frame.frameId}...`);

        const textPrompt = buildSnippetPrompt(frame, options.context);
        const images: ClaudeImage[] = [];

        if (frame.imagePath) {
            const imageData = await loadImageAsBase64(frame.imagePath);
            if (imageData) {
                images.push({
                    mediaType: imageData.mimeType,
                    data: imageData.data,
                    label: `[REFERENCE IMAGE FOR FRAME ${frame.frameId}] Observe this layout and recreate it using Manim shapes:`
                });
            }
        }

        try {
            const modelText = await generateText({
                cachedSystem: manimKnowledge(),
                prompt: textPrompt,
                images,
                model: options.model,
                task: "snippet",
                label: `snippet-frame-${frame.frameId}`
            });

            if (!modelText) {
                console.warn(`[ComplexAnimationGenerator] Empty response for Frame ${frame.frameId}`);
                continue;
            }

            // Snippets are only context for codegen, whose output is post-processed.
            const snippet = stripCodeFences(modelText);

            snippets.push({
                frameId: frame.frameId,
                sceneTitle: frame.sceneTitle,
                manimSnippet: snippet,
                usageNotes: `Modular snippet for specific frame layout.`
            });

            console.log(`[ComplexAnimationGenerator] ✓ Generated snippet for Frame ${frame.frameId} (${snippet.length} chars)`);
        } catch (err) {
            console.error(`[ComplexAnimationGenerator] Failed to generate snippet for Frame ${frame.frameId}:`, err);
        }
    }

    // Step 3: Save snippets if outputPath provided
    if (options.outputPath && snippets.length > 0) {
        const output = JSON.stringify(snippets, null, 2);
        await writeFile(options.outputPath, output, "utf-8");
        console.log(`[ComplexAnimationGenerator] Saved ${snippets.length} snippet(s) to ${options.outputPath}`);
    }

    return snippets;
}

/**
 * Formats snippets as context for the main Manim generator prompt
 */
export function formatSnippetsAsContext(snippets: ComplexAnimationOutput): string {
    if (snippets.length === 0) return "";

    return `
**PRE-GENERATED ANIMATION SNIPPETS (ideas)**
Helper methods drafted per frame. Reuse what is correct, but the scene contract and the
authoring guide take precedence (each frame still needs begin_frame/end_frame in construct()).

${snippets.map(s => `
### SNIPPET FOR FRAME ${s.frameId}: ${s.sceneTitle}
Usage: ${s.usageNotes}

${s.manimSnippet}
`).join("\n")}

**END OF SNIPPETS**
`;
}
