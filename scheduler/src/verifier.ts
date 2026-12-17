import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DATA_DIR } from "./config.js";
import { wavHeader } from "./wav.js";

const directory = join(DATA_DIR, "..", "models", "verification");
const binary = join(directory, "sherpa-onnx-offline");
const model = join(directory, "model.int8.onnx");
const tokens = join(directory, "tokens.txt");
export const verifierReady = () => [binary, model, tokens].every(path => existsSync(path));

export async function verifyAudio(pcm: Buffer, signal?: AbortSignal): Promise<string> {
  if (!verifierReady()) return "";
  signal?.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "r2t2-verify-"));
  try {
    const wav = join(dir, "speech.wav");
    await writeFile(wav, Buffer.concat([wavHeader(pcm.length), pcm]), { mode: 0o600 });
    const { stderr } = await promisify(execFile)(binary, [
      "--zipformer-ctc-model=" + model, "--tokens=" + tokens,
      "--num-threads=2", "--model-type=zipformer2_ctc", wav,
    ], { signal, timeout: 20_000, maxBuffer: 1024 * 1024 });
    const line = stderr.split("\n").find(line => line.startsWith("{"));
    if (!line) throw new Error("缺少复核结果");
    const result: unknown = JSON.parse(line);
    if (!result || typeof result !== "object" || !("text" in result) || typeof result.text !== "string")
      throw new Error("无效复核结果");
    return result.text.trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
