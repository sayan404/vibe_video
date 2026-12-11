/**
 * Utility functions for Manim script post-processing and normalization.
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

let latexCache: boolean | null = null;

/**
 * Whether renders can use LaTeX (MathTex). Always true in the docker sandbox (the
 * image ships TeX Live). In local mode Python is asked, using the same check the
 * component library uses (a real test compile, cached per install).
 * VV_LATEX=1/0 forces the answer.
 */
export function renderLatexAvailable(): boolean {
    const forced = process.env.VV_LATEX?.trim().toLowerCase();
    if (forced === "1" || forced === "true") return true;
    if (forced === "0" || forced === "false") return false;
    if (process.env.VV_SANDBOX_MODE === "docker") return true;
    if (latexCache !== null) return latexCache;
    const pyDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "python", "manim_renderer");
    const r = spawnSync(process.env.PYTHON || "python",
        ["-c", "from vv_components.tex import latex_available; print(latex_available())"],
        { cwd: pyDir, encoding: "utf-8", timeout: 120_000, windowsHide: true });
    latexCache = r.status === 0 && r.stdout.trim() === "True";
    return latexCache;
}

/** True when the script uses the component library (it handles missing LaTeX itself). */
export function usesComponentLibrary(code: string): boolean {
    return /^\s*from\s+vv_components\s+import\b/m.test(code);
}

/**
 * Last step before a generated script is saved: scripts built on vv_components are
 * left as they are; older plain-Manim scripts lose their LaTeX only when the render
 * target has none.
 */
export function prepareScriptForRender(code: string): string {
    if (usesComponentLibrary(code) || renderLatexAvailable()) return code;
    return normalizeToNoTex(code);
}

/**
 * Normalizes a Manim script to be "LaTeX-free" by forcing Pango-based Text 
 * components and disabling TeX-based defaults.
 * 
 * Target environments: Windows systems without a LaTeX distribution (MikTeX/TeX Live).
 */
export function normalizeToNoTex(code: string): string {
    // 1. Force NumberLine to use Text (Pango) labels instead of TeX
    // This handles multiline NumberLine(...) calls by using a regex that doesn't stop at newlines.
    // We look for NumberLine( and inject label_constructor=Text if not present.
    let processed = code.replace(/NumberLine\s*\(([^)]+)\)/gs, (match, contents) => {
        if (contents.includes("label_constructor=")) return match;
        const hasIncludeNumbers = contents.includes("include_numbers=");
        const prefix = hasIncludeNumbers ? "" : "include_numbers=True, ";
        return `NumberLine(${prefix}label_constructor=Text, ${contents})`;
    });

    // 2. Broadly replace MathTex and Tex with Text
    // Note: This is a bit "sledgehammer" but necessary for LaTeX-free environments.
    processed = processed.replace(/\bMathTex\b/g, "Text");
    processed = processed.replace(/\bTex\s*\(/g, "Text(");

    return processed;
}
