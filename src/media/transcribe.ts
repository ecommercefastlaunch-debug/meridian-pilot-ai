import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { env } from "@/lib/env";
import { getObjectBuffer } from "./storage";

const run = promisify(execFile);

export interface Transcript {
  language: string | null;
  provider: string;
  segments: Array<{ start_ms: number; end_ms: number; text: string }>;
}

/**
 * Timestamped transcript.
 *  - openai: Whisper via the audio transcriptions API (works for English and Taglish).
 *  - deterministic: reads a sidecar "<key>.transcript.json" if one was uploaded (demo, tests,
 *    or a transcript exported from an editor). Returns null otherwise.
 *  - none: transcription disabled.
 * The transcript is untrusted content: it is shown to agents only inside <untrusted_content>.
 */
export async function transcribe(file: string, storageKey: string): Promise<Transcript | null> {
  const provider = env().TRANSCRIBE_PROVIDER;
  if (provider === "none") return null;
  if (provider === "deterministic") {
    try {
      const raw = JSON.parse((await getObjectBuffer(`${storageKey}.transcript.json`)).toString("utf8")) as Transcript;
      return { language: raw.language ?? null, provider: "sidecar", segments: raw.segments.map((s) => ({ start_ms: Number(s.start_ms), end_ms: Number(s.end_ms), text: String(s.text).slice(0, 2000) })) };
    } catch {
      return null;
    }
  }
  const key = env().OPENAI_API_KEY;
  if (!key) throw new Error("TRANSCRIBE_PROVIDER=openai needs OPENAI_API_KEY");
  const audio = `${file}.mp3`;
  await run("ffmpeg", ["-v", "error", "-y", "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k", audio]);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(await readFile(audio))], { type: "audio/mpeg" }), "audio.mp3");
  form.append("model", "whisper-1");
  form.append("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "segment");
  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
  if (!res.ok) throw new Error(`transcription API returned ${res.status}`);
  const j = (await res.json()) as { language?: string; segments?: Array<{ start: number; end: number; text: string }> };
  return { language: j.language ?? null, provider: "openai-whisper-1", segments: (j.segments ?? []).map((s) => ({ start_ms: Math.round(s.start * 1000), end_ms: Math.round(s.end * 1000), text: s.text.trim() })) };
}
