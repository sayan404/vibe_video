import { z } from "zod";

/**
 * School curriculum a video is made for. Launch scope: Math and Physics, classes 6-12,
 * boards CBSE, ICSE/ISC (CISCE), WBBSE (West Bengal, classes 6-10) and WBCHSE
 * (West Bengal higher secondary, classes 11-12).
 */

export const BOARDS = ["CBSE", "ICSE", "WBBSE", "WBCHSE"] as const;
export type Board = (typeof BOARDS)[number];

export const SUBJECTS = ["math", "physics"] as const;
export type Subject = (typeof SUBJECTS)[number];

export const BOARD_INFO: Record<Board, { label: string; classes: [number, number]; textbooks: string }> = {
  CBSE: { label: "CBSE", classes: [6, 12], textbooks: "NCERT textbooks" },
  ICSE: { label: "ICSE / ISC (CISCE)", classes: [6, 12], textbooks: "ICSE (classes 6-10) and ISC (classes 11-12) syllabus" },
  WBBSE: { label: "West Bengal Board (WBBSE)", classes: [6, 10], textbooks: "WBBSE syllabus" },
  WBCHSE: { label: "West Bengal Higher Secondary (WBCHSE)", classes: [11, 12], textbooks: "WBCHSE syllabus" },
};

export const SUBJECT_LABEL: Record<Subject, string> = { math: "Mathematics", physics: "Physics" };

export const CurriculumSchema = z
  .object({
    board: z.enum(BOARDS),
    classLevel: z.number().int().min(6).max(12),
    subject: z.enum(SUBJECTS),
    chapter: z.string().trim().max(120).optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    const [lo, hi] = BOARD_INFO[c.board].classes;
    if (c.classLevel < lo || c.classLevel > hi) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["classLevel"],
        message: `${c.board} covers classes ${lo}-${hi}`,
      });
    }
  });

export type Curriculum = z.infer<typeof CurriculumSchema>;

export type TargetAudience = "beginner" | "intermediate" | "advanced";

/** Default depth for a class: 6-8 beginner, 9-10 intermediate, 11-12 advanced. */
export function audienceForClass(classLevel: number): TargetAudience {
  if (classLevel <= 8) return "beginner";
  if (classLevel <= 10) return "intermediate";
  return "advanced";
}

/** "CBSE Class 9 · Physics" */
export function curriculumTitle(c: Curriculum): string {
  return `${c.board === "ICSE" && c.classLevel >= 11 ? "ISC" : c.board} Class ${c.classLevel} · ${SUBJECT_LABEL[c.subject]}`;
}

/**
 * Context block given to every AI step so content, notation and examples match what
 * the student is taught. Empty string when the run has no curriculum (older runs).
 */
export function curriculumContext(c: Curriculum | undefined): string {
  if (!c) return "";
  const info = BOARD_INFO[c.board];
  const age = c.classLevel + 5;
  const lines = [
    "AUDIENCE AND CURRICULUM",
    `- Student: ${curriculumTitle(c)} (${info.label}), about ${age}-${age + 1} years old, in India.`,
    c.chapter ? `- Chapter / unit: ${c.chapter}` : "",
    `- Follow the ${info.textbooks}: use the same terms, notation, symbols and order of ideas a student meets in class ${c.classLevel}.`,
    `- Do not use methods from later classes (for example no calculus before class 11, no trigonometry before class 10).`,
    c.subject === "physics"
      ? "- Physics: SI units with unit symbols (m, s, kg, N, m/s²); g = 9.8 m/s² unless the syllabus uses 10 m/s²; Cartesian sign convention for lenses and mirrors."
      : "- Mathematics: Indian school notation (e.g. ÷ for division in early classes, 'cm' and '₹' in word problems); show every step of a calculation.",
    "- Examples from everyday Indian life (cricket, trains, rupees, monsoon, school) where they help.",
    "- On-screen text and narration in English.",
  ];
  return lines.filter(Boolean).join("\n");
}
