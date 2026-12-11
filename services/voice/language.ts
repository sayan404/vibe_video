/**
 * Narration languages. The chosen language is used for the narration, captions and all
 * text on screen; formulas, numbers and units stay in standard notation.
 */

export const LANGUAGES = ["en", "hi", "bn"] as const;
export type Language = (typeof LANGUAGES)[number];

export const LANGUAGE_INFO: Record<Language, { name: string; native: string; script: string; locale: string }> = {
  en: { name: "English", native: "English", script: "Latin", locale: "en-IN" },
  hi: { name: "Hindi", native: "हिन्दी", script: "Devanagari", locale: "hi-IN" },
  bn: { name: "Bengali", native: "বাংলা", script: "Bengali", locale: "bn-IN" },
};

/**
 * The language rule added to every prompt that writes narration or on-screen text.
 * Empty for English, so English runs are unchanged.
 */
export function languageInstruction(lang: Language): string {
  if (lang === "en") return "";
  const { name, script } = LANGUAGE_INFO[lang];
  return [
    `LANGUAGE: ${name}. Write the narration, titles, labels, bullet points, captions and every other word`,
    `shown on screen in ${name} (${script} script), the way a teacher in a ${name}-medium class would say it.`,
    "Keep numbers, units, symbols and formulas in standard notation (digits 0-9, MathTex for formulas).",
    "The first time a technical term appears you may add the English term in brackets, as textbooks do.",
    `${name} words go in Text(...) only, never inside MathTex or Tex (LaTeX cannot typeset ${script}).`,
  ].join("\n");
}

/** Short phrase for prompts that only need to name the language ("plain spoken Hindi"). */
export function spokenLanguage(lang: Language): string {
  return LANGUAGE_INFO[lang].name;
}

/** Characters of the Indic scripts we support (Devanagari U+0900-097F, Bengali U+0980-09FF). */
export const INDIC_RE = /[ऀ-৿]/;
