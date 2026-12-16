import type { FileHandle } from "node:fs/promises";
import {
  BATCH_MAX_BYTES, BATCH_UNGUIDED_BYTES, BATCH_MIN_MS, BATCH_TAIL_MS, BYTES_PER_SAMPLE, CHANNELS, SAMPLE_RATE,
  VAD_SILENCE_THRESHOLD, VAD_SPEECH_ONSET_WINDOWS, VAD_SPEECH_THRESHOLD, VAD_WINDOW_BYTES, VAD_WINDOW_MS,
} from "./config.js";
import type { SileroVad } from "./vad/silero.js";

const bytesPerSecond = SAMPLE_RATE * BYTES_PER_SAMPLE * CHANNELS;
interface Window { power: number; speech: number }
export interface AudioBlock { pcm: Buffer; start: number; end: number; voiced: boolean }

// Prefer a pause with quiet audio on both sides. Silero can lag the acoustic
// boundary, so use local energy as well as speech probability.
export function cutAfter(frames: Window[], remainingMs: number): number {
  const limit = Math.min(frames.length - 2, Math.floor((remainingMs - BATCH_TAIL_MS) / VAD_WINDOW_MS));
  let best = -Infinity;
  let cut = limit;
  for (let i = Math.ceil(BATCH_MIN_MS / VAD_WINDOW_MS); i <= limit; i++) {
    let score = 0;
    for (let j = 0; j < 6; j++) {
      const l = frames[i - 1 - j], r = frames[i + j];
      if (!l || !r) break;
      const peak = Math.max(l.power, r.power);
      const penalty = 0.6 * Math.log10(1 + peak) + 3 * Math.max(l.speech, r.speech);
      score += (9 - penalty) / (1 + j);
    }
    score += 3 * i / frames.length;
    if (score > best) { best = score; cut = i; }
  }
  return cut;
}

async function readExact(file: FileHandle, offset: number, length: number): Promise<Buffer> {
  const data = Buffer.allocUnsafe(length);
  for (let done = 0; done < length;) {
    const { bytesRead } = await file.read(data, done, length - done, offset + done);
    if (!bytesRead) throw new Error("录音在补转期间被截断");
    done += bytesRead;
  }
  return data;
}

export async function* blocks(file: FileHandle, size: number, vad: Pick<SileroVad, "processWindow">, unguided = false):
    AsyncGenerator<AudioBlock> {
  if (!size || size % (BYTES_PER_SAMPLE * CHANNELS)) throw new Error("录音为空或采样不完整");
  let pcm: Buffer = Buffer.alloc(0);
  let frames: Window[] = [];
  for (let offset = 0; offset < size;) {
    const remaining = size - offset;
    const length = Math.min(remaining, unguided ? BATCH_UNGUIDED_BYTES : BATCH_MAX_BYTES);
    const next = await readExact(file, offset + pcm.length, length - pcm.length);
    pcm = pcm.length ? Buffer.concat([pcm, next]) : next;
    for (let i = frames.length * VAD_WINDOW_BYTES; i < length; i += VAD_WINDOW_BYTES) {
      let frame = pcm.subarray(i, i + VAD_WINDOW_BYTES);
      if (frame.length < VAD_WINDOW_BYTES) frame = Buffer.concat([frame], VAD_WINDOW_BYTES);
      let power = 0;
      for (let j = 0; j < frame.length; j += BYTES_PER_SAMPLE) power += frame.readInt16LE(j) ** 2;
      frames.push({ power: power * BYTES_PER_SAMPLE / frame.length, speech: await vad.processWindow(frame) });
    }
    const count = remaining <= length ? frames.length : cutAfter(frames, remaining * 1000 / bytesPerSecond);
    const used = Math.min(count * VAD_WINDOW_BYTES, length);
    let consecutive = 0, voiced = false;
    for (const { speech } of frames.slice(0, count)) {
      if (speech >= VAD_SPEECH_THRESHOLD) consecutive++;
      else if (speech < VAD_SILENCE_THRESHOLD) consecutive = 0;
      if (consecutive >= VAD_SPEECH_ONSET_WINDOWS) { voiced = true; break; }
    }
    yield { pcm: pcm.subarray(0, used), start: offset / bytesPerSecond,
      end: (offset + used) / bytesPerSecond, voiced };
    offset += used;
    pcm = pcm.subarray(used);
    frames = frames.slice(count);
  }
}
