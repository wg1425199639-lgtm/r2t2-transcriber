import { lstat, mkdir, mkdtemp, opendir, rename } from "node:fs/promises";
import { join } from "node:path";
import { BYTES_PER_SAMPLE, CHANNELS, DATA_DIR, SAMPLE_RATE } from "./config.js";
import type { R2T2Adapter } from "./asr/r2t2-adapter.js";
import type { ServerMessage } from "./protocol.js";
import { transcribeFile } from "./transcribe-file.js";

type Files = Extract<ServerMessage, { type: "recovery.files" }>;
export type RecoveryStatus = Extract<ServerMessage, { type: "recovery.status" }>;
const recordingId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const limit = 50;

export async function recentRecordings(base = DATA_DIR): Promise<Files> {
  const dir = join(base, "sessions");
  await mkdir(dir, { recursive: true });
  const files: Files["files"] = [];
  for await (const entry of await opendir(dir)) {
    const id = entry.name.slice(0, -4);
    if (!entry.isFile() || !entry.name.endsWith(".pcm") || !recordingId.test(id)) continue;
    const info = await lstat(join(dir, entry.name)).catch(() => undefined);
    if (!info?.isFile() || info.size < BYTES_PER_SAMPLE || info.size % BYTES_PER_SAMPLE) continue;
    const pending = await lstat(join(dir, id + ".pending")).then(f => f.isFile(), () => false);
    files.push({ id, saved: info.mtimeMs, seconds: info.size / (BYTES_PER_SAMPLE * SAMPLE_RATE * CHANNELS), pending });
    files.sort((a, b) => b.saved - a.saved);
    if (files.length > limit) files.pop();
  }
  return { type: "recovery.files", files };
}

export async function recoverRecording(id: string, context: string, start: (api: R2T2Adapter) => Promise<void>,
  signal: AbortSignal, progress: (percent: number) => void): Promise<string> {
  if (!recordingId.test(id)) throw new Error("无效的录音编号");
  const source = join(DATA_DIR, "sessions", id);
  const root = join(DATA_DIR, "补转");
  await mkdir(root, { mode: 0o700, recursive: true });
  const dir = await mkdtemp(join(root, new Date().toISOString().replace(/[:.]/g, "-") + "-"));
  const result = await transcribeFile(source + ".pcm", dir, context, start, signal, progress);
  try {
    await rename(source + ".pending", join(dir, "已补转.pending"));
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) console.error("无法归档待恢复标记", err);
  }
  return result;
}
