import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { buildCaptionCues, splitIntoCues, splitSentences } from "../pipeline/captions.js";
import { wordCount } from "../pipeline/timing.js";
import { PlannedRunInputSchema } from "../studio/context.js";
import { languageInstruction } from "./language.js";
import { beatsText, FakeVoiceProvider, joinWavs, toneWav, voiceProviderFor } from "./narration.js";

const wavSeconds = (b: Buffer) => b.readUInt32LE(40) / (b.readUInt32LE(28));

describe("Hindi and Bengali text", () => {
  it("splits sentences at the danda as well as . ! ?", () => {
    assert.deepEqual(splitSentences("हम भिन्न जोड़ेंगे। पहले हर बराबर करें! Done."), [
      "हम भिन्न जोड़ेंगे।", "पहले हर बराबर करें!", "Done.",
    ]);
    assert.deepEqual(splitSentences("আমরা ভগ্নাংশ যোগ করব। তারপর দেখব।"), ["আমরা ভগ্নাংশ যোগ করব।", "তারপর দেখব।"]);
  });

  it("counts Indic words whole (vowel signs are marks, not word breaks)", () => {
    assert.equal(wordCount("भिन्नों को जोड़ना"), 3);
    assert.equal(wordCount("আমরা ভগ্নাংশ যোগ করব"), 4);
    assert.equal(wordCount("Add the fractions"), 3);
  });

  it("keeps Indic caption cues as whole words", () => {
    const cues = splitIntoCues("हम भिन्न जोड़ेंगे। पहले हर बराबर करें।");
    assert.equal(cues.length, 2);
    assert.ok(cues.every((c) => !c.startsWith(" ")));
  });

  it("adds a language rule to prompts only for Hindi and Bengali", () => {
    assert.equal(languageInstruction("en"), "");
    assert.match(languageInstruction("hi"), /Hindi \(Devanagari script\)/);
    assert.match(languageInstruction("bn"), /never inside MathTex/);
  });

  it("defaults runs to English and refuses other languages", () => {
    const base = { request: "Add fractions", seconds: 60, curriculum: { board: "CBSE", classLevel: 7, subject: "math" } };
    assert.equal(PlannedRunInputSchema.parse(base).language, "en");
    assert.equal(PlannedRunInputSchema.parse({ ...base, language: "bn" }).language, "bn");
    assert.throws(() => PlannedRunInputSchema.parse({ ...base, language: "fr" }));
  });
});

describe("captions timed by sentence", () => {
  it("shows each sentence exactly while it is spoken", () => {
    const cues = buildCaptionCues(
      [{ frameId: 1, voiceoverScript: "One. Two.", beats: [{ start: 0, end: 1.5, text: "One." }, { start: 1.75, end: 3, text: "Two." }] },
       { frameId: 2, voiceoverScript: "Three." }],
      { frames: [{ frameId: 1, planned: 4, start: 0, end: 4 }, { frameId: 2, planned: 3, start: 4, end: 7 }] }
    );
    assert.equal(cues.length, 3);
    assert.equal(cues[0]!.start, 0);
    assert.equal(cues[1]!.start, 1.75);
    assert.ok(Math.abs(cues[1]!.end - 3.2) < 1e-9);
    assert.ok(cues[2]!.start >= 4, "a scene without beats is still timed by length");
  });

  it("lists sentence times for the scene prompt", () => {
    assert.equal(beatsText([{ start: 0, end: 2.04, text: "Hi." }]), '  1. 0.0-2.0 s: "Hi."');
  });
});

describe("voice providers", () => {
  it("uses Sarvam for Hindi and Bengali and the fake voice in tests", () => {
    const saved = process.env.VV_TTS;
    delete process.env.VV_TTS;
    assert.equal(voiceProviderFor("hi").name, "sarvam");
    assert.equal(voiceProviderFor("bn").name, "sarvam");
    assert.equal(voiceProviderFor("en").name, "default");
    process.env.VV_TTS = "fake";
    assert.equal(voiceProviderFor("hi").name, "fake");
    if (saved === undefined) delete process.env.VV_TTS;
    else process.env.VV_TTS = saved;
  });

  it("writes WAV files of the expected length and joins them", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "vv-voice-"));
    const file = await new FakeVoiceProvider().synthesize("one two three four", "hi", path.join(dir, "n1"));
    const wav = await readFile(file);
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.ok(Math.abs(wavSeconds(wav) - 1.4) < 0.01);
    const joined = joinWavs([toneWav(1), toneWav(0.5)]);
    assert.ok(Math.abs(wavSeconds(joined) - 1.5) < 0.01);
  });
});
