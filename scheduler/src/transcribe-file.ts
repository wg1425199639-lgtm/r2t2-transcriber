import { verifyAudio, verifierReady } from "./verifier.js";
import { constants } from "node:fs";
import { appendFile, open, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { R2T2Adapter } from "./asr/r2t2-adapter.js";
import { blocks } from "./batch.js";
import { writeReview } from "./review.js";
import { BYTES_PER_SAMPLE, SAMPLE_RATE, CHANNELS } from "./config.js";
import { SileroVad } from "./vad/silero.js";

function clock(seconds: number): string {
  return [seconds / 3600, seconds / 60 % 60, seconds % 60]
    .map((v) => String(Math.floor(v)).padStart(2, "0")).join(":");
}

export class InvalidRecording extends Error {}

export async function transcribeFile(path: string, dir: string, context: string,
  start: (api: R2T2Adapter) => Promise<void>, signal: AbortSignal, progress: (percent: number) => void,
): Promise<string> {
  signal.throwIfAborted();
  const api = new R2T2Adapter("offline");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const draft = join(dir, "快速补转中.txt");
  const timeline = join(dir, "快速补转时间轴.txt");
  const reference = join(dir, "独立复核.txt");
  let enabled = verifierReady();
  let vad: SileroVad | undefined;
  const cancel = () => { void api.stop().catch(console.error); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const input = await file.stat();
    const { size } = input;
    if (!input.isFile() || size % BYTES_PER_SAMPLE || !size) {
      throw new InvalidRecording("录音必须是完整的单声道 16 位 PCM 文件");
    }
    vad = await SileroVad.create();
    signal.throwIfAborted();
    const parts = blocks(file, size, vad, !context);
    const [started, first] = await Promise.allSettled([start(api), parts.next()]);
    if (started.status === "rejected") throw started.reason;
    if (first.status === "rejected") throw first.reason;
    let current = first.value;
    let written = false;
    let consecutiveEmptyVoiced = 0;
    while (!current.done) {
      signal.throwIfAborted();
      const { pcm, start, end, voiced } = current.value;
      // CPU segmentation can look ahead one block while Metal decodes the current block.
      const [result, lookahead, independent] = await Promise.allSettled([
        voiced ? api.transcribeBlock(pcm, context, signal) : Promise.resolve(""),
        parts.next(),
        enabled && voiced ? verifyAudio(pcm, signal) : Promise.resolve(""),

      ]);
      if (result.status === "rejected") throw result.reason;
      if (lookahead.status === "rejected") throw lookahead.reason;
      const text = result.value.replace(/\s+/gu, " ").trim();
      const stamp = `[${clock(start)}–${clock(end)}]`;
      signal.throwIfAborted();
      if (enabled && voiced) {
        const note = independent.status === "fulfilled"
          ? independent.value || "（未识别出文字）" : "（独立复核失败，后续仅保留主稿）";
        if (independent.status === "rejected") enabled = false;
        try {
          await appendFile(reference, stamp + " " + note + "\n", { mode: 0o600 });
        } catch {
          enabled = false;
          console.error("[recovery] 独立复核稿写入失败");
        }
      }
      if (voiced && !text) {
        consecutiveEmptyVoiced++;
        console.error(`[recovery] ${stamp} VAD detected energy/speech but offline ASR returned empty text (${consecutiveEmptyVoiced})`);
        if (consecutiveEmptyVoiced >= 3) {
          throw new Error(`${clock(start)} 连续 ${consecutiveEmptyVoiced} 段有语音但无返回文字`);
        }
        await appendFile(timeline, `${stamp} （未识别出文字，请按需核听）\n`);
      } else {
        consecutiveEmptyVoiced = 0;
        await appendFile(timeline, `${stamp} ${text || "（未检测到语音，请按需核听）"}\n`);
      }
      if (text) {
        await appendFile(draft, text + "\n");
        written = true;
      }
      progress(Math.min(99, Math.floor(end * SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE * 100 / size)));
      current = lookahead.value;
    }
    if (!written) throw new Error("未识别到语音");
    const final = await stat(path);
    if (final.size !== size || final.ino !== input.ino || final.mtimeMs !== input.mtimeMs) {
      throw new InvalidRecording("补转期间原录音发生变化");
    }
    signal.throwIfAborted();
    const result = join(dir, "补转稿.txt");
    await rename(draft, result);
    await writeReview(path, timeline, dir).catch((err: unknown) => {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") return;
      console.error("未生成两稿核对", err);
    });
    return result;
  } finally {
    signal.removeEventListener("abort", cancel);
    await Promise.allSettled([api.stop(), vad?.dispose(), file.close()]);
  }
}
