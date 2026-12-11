import { writeFile } from "node:fs/promises";
import path from "node:path";

import { synthesizeVoiceover } from "../gemini/voiceSynthesizer.js";
import { recordTtsUsage, sarvamUsd } from "../llm/usage.js";
import { splitSentences, type NarrationBeat } from "../pipeline/captions.js";
import { hostPath, runInSandboxOrThrow } from "../sandbox/runner.js";
import { probeDurationSeconds } from "../utils/videoFrames.js";
import { LANGUAGE_INFO, type Language } from "./language.js";

/**
 * Narration audio for one scene, voiced sentence by sentence: every sentence is
 * synthesized on its own, then joined with a short pause. The sentence lengths give
 * exact caption timing and animation beats, whatever the provider (Sarvam returns no
 * timestamps).
 *
 * Providers: Sarvam Bulbul for Hindi and Bengali (SARVAM_API_KEY), the existing
 * English provider (TTS_PROVIDER, Deepgram by default), and a fake tone for tests
 * (VV_TTS=fake).
 */

export interface VoiceProvider {
  readonly name: string;
  /** Writes the audio for `text` next to `outBase` (extension chosen by the provider); returns its path. */
  synthesize(text: string, lang: Language, outBase: string): Promise<string>;
}

export interface NarrationAudio {
  path: string;
  seconds: number;
  beats: NarrationBeat[];
  provider: string;
}

/** Pause between sentences. */
export const SENTENCE_GAP = 0.25;
const SARVAM_MAX_CHARS = 2500;

// ---- providers ------------------------------------------------------------------------

class SarvamProvider implements VoiceProvider {
  readonly name = "sarvam";

  async synthesize(text: string, lang: Language, outBase: string): Promise<string> {
    const key = process.env.SARVAM_API_KEY;
    if (!key) throw new Error(`SARVAM_API_KEY is not set: it is needed to voice ${LANGUAGE_INFO[lang].name} narration.`);
    const model = process.env.SARVAM_TTS_MODEL || "bulbul:v3";
    const body = {
      text: text.slice(0, SARVAM_MAX_CHARS),
      language_code: LANGUAGE_INFO[lang].locale,
      model,
      speaker: process.env[`SARVAM_SPEAKER_${lang.toUpperCase()}`] || process.env.SARVAM_SPEAKER || "shubh",
      pace: Number(process.env.SARVAM_PACE) || 1,
      speech_sample_rate: 24000,
      enable_preprocessing: true,
    };
    let lastError = "";
    for (let attempt = 1; attempt <= 3; attempt++) {
      const resp = await fetch("https://api.sarvam.ai/text-to-speech", {
        method: "POST",
        headers: { "api-subscription-key": key, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      if (resp.ok) {
        const json = (await resp.json()) as { audios?: string[] };
        if (!json.audios?.length) throw new Error("Sarvam returned no audio.");
        const out = `${outBase}.wav`;
        // One base64 WAV per item; a long text may come back in several parts.
        const parts = json.audios.map((a) => Buffer.from(a, "base64"));
        await writeFile(out, parts.length === 1 ? parts[0]! : joinWavs(parts));
        await recordTtsUsage({ provider: "sarvam", model, characters: body.text.length, usd: sarvamUsd(body.text.length) });
        return out;
      }
      lastError = `Sarvam text to speech failed (${resp.status}): ${(await resp.text()).slice(0, 300)}`;
      // Retry rate limits and server errors; a bad request will not get better.
      if (resp.status !== 429 && resp.status < 500) break;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
    throw new Error(lastError);
  }
}

/** English: the provider the rest of the app uses (TTS_PROVIDER, Deepgram by default). */
class DefaultEnglishProvider implements VoiceProvider {
  readonly name = "default";

  async synthesize(text: string, _lang: Language, outBase: string): Promise<string> {
    return await synthesizeVoiceover(text, `${outBase}.mp3`);
  }
}

/** Tests: a quiet tone as long as the sentence would take to say (no network, no cost). */
export class FakeVoiceProvider implements VoiceProvider {
  readonly name = "fake";

  async synthesize(text: string, _lang: Language, outBase: string): Promise<string> {
    const words = text.split(/\s+/).filter(Boolean).length;
    const out = `${outBase}.wav`;
    await writeFile(out, toneWav(Math.max(0.6, words * 0.35)));
    return out;
  }
}

export function voiceProviderFor(lang: Language): VoiceProvider {
  if (process.env.VV_TTS === "fake") return new FakeVoiceProvider();
  if (lang !== "en" || process.env.VV_VOICE_EN === "sarvam") return new SarvamProvider();
  return new DefaultEnglishProvider();
}

// ---- narration ------------------------------------------------------------------------

/** Long sentences are cut at commas so no request goes over the provider's limit. */
function voiceUnits(text: string): string[] {
  const out: string[] = [];
  for (const s of splitSentences(text)) {
    if (s.length <= SARVAM_MAX_CHARS) {
      out.push(s);
      continue;
    }
    let cur = "";
    for (const part of s.split(/(?<=[,;:])\s+/)) {
      if (cur && cur.length + part.length + 1 > SARVAM_MAX_CHARS) {
        out.push(cur);
        cur = part;
      } else {
        cur = cur ? `${cur} ${part}` : part;
      }
    }
    if (cur) out.push(cur.slice(0, SARVAM_MAX_CHARS));
  }
  return out;
}

/** Voices `text` sentence by sentence into `<dir>/narration.wav` and returns its timing. */
export async function synthesizeNarration(
  runId: string, text: string, lang: Language, dir: string, workDir: string
): Promise<NarrationAudio> {
  const provider = voiceProviderFor(lang);
  const units = voiceUnits(text);
  if (units.length === 0) throw new Error("The narration is empty.");
  const parts: string[] = [];
  const lengths: number[] = [];
  for (const [i, unit] of units.entries()) {
    const file = await provider.synthesize(unit, lang, path.join(dir, `narration.${i + 1}`));
    parts.push(file);
    lengths.push(await probeDurationSeconds(file));
  }

  const out = path.join(dir, "narration.wav");
  const n = parts.length;
  const chains = parts.map((_, i) =>
    `[${i}:a]aresample=24000,aformat=sample_fmts=s16:channel_layouts=mono${i < n - 1 ? `,apad=pad_dur=${SENTENCE_GAP}` : ""}[a${i}]`
  );
  const filter = `${chains.join(";")};${parts.map((_, i) => `[a${i}]`).join("")}concat=n=${n}:v=0:a=1[out]`;
  await runInSandboxOrThrow({
    tool: "ffmpeg",
    label: "join-narration",
    workDir,
    timeoutMs: 5 * 60 * 1000,
    args: ["-y", ...parts.flatMap((p) => ["-i", hostPath(p)]), "-filter_complex", filter, "-map", "[out]",
      "-c:a", "pcm_s16le", hostPath(out)],
  });

  const beats: NarrationBeat[] = [];
  let t = 0;
  units.forEach((unit, i) => {
    beats.push({ start: round2(t), end: round2(t + lengths[i]!), text: unit });
    t += lengths[i]! + (i < n - 1 ? SENTENCE_GAP : 0);
  });
  const seconds = await probeDurationSeconds(out);
  return { path: out, seconds, beats, provider: provider.name };
}

/** "Sentence 1 at 0.0-3.2 s: ..." lines for the scene prompt (animation beats). */
export function beatsText(beats: NarrationBeat[]): string {
  return beats.map((b, i) => `  ${i + 1}. ${b.start.toFixed(1)}-${b.end.toFixed(1)} s: "${b.text}"`).join("\n");
}

const round2 = (x: number) => Math.round(x * 100) / 100;

// ---- WAV helpers -----------------------------------------------------------------------

function wavHeader(dataBytes: number, sampleRate: number, channels = 1, bits = 16): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE((sampleRate * channels * bits) / 8, 28);
  h.writeUInt16LE((channels * bits) / 8, 32);
  h.writeUInt16LE(bits, 34);
  h.write("data", 36);
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

/** A soft 220 Hz tone of `seconds` (16-bit mono, 16 kHz). */
export function toneWav(seconds: number, sampleRate = 16000): Buffer {
  const samples = Math.round(seconds * sampleRate);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 1500), i * 2);
  }
  return Buffer.concat([wavHeader(data.length, sampleRate), data]);
}

/** PCM data chunk of a WAV file (skips any extra chunks before "data"). */
function wavData(buf: Buffer): { data: Buffer; sampleRate: number; channels: number; bits: number } {
  let off = 12;
  let fmt = { sampleRate: 24000, channels: 1, bits: 16 };
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === "fmt ") {
      fmt = { channels: buf.readUInt16LE(off + 10), sampleRate: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) };
    } else if (id === "data") {
      return { data: buf.subarray(off + 8, Math.min(buf.length, off + 8 + size)), ...fmt };
    }
    off += 8 + size + (size % 2);
  }
  throw new Error("Not a WAV file.");
}

/** Joins WAV files with the same format. */
export function joinWavs(parts: Buffer[]): Buffer {
  const decoded = parts.map(wavData);
  const first = decoded[0]!;
  const data = Buffer.concat(decoded.map((d) => d.data));
  return Buffer.concat([wavHeader(data.length, first.sampleRate, first.channels, first.bits), data]);
}
