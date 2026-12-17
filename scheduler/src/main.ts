import { Meeting, LiveGuard, anomaly, retryPlain, type Mode } from "./meeting.js";
import { verifyAudio, verifierReady } from "./verifier.js";
import { appendFile } from "node:fs/promises";
import { ProofService } from "./proof-service.js";
import { ProofLlmStore } from "./proof-llm-store.js";
import { ProofLlmService, testLlmConnection } from "./proof-llm.js";
import { KnowledgeStore } from "./phonetic-rag.js";
import { CaptionStyleStore } from "./caption-style-store.js";
import { recentRecordings, recoverRecording, type RecoveryStatus } from "./recovery.js";
import { execFile, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, statfs, rename, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { WebSocket } from "ws";
import type { AsrAdapter, AsrSession } from "./asr/adapter.js";
import { MockAsrAdapter } from "./asr/mock-adapter.js";
import { R2T2Adapter } from "./asr/r2t2-adapter.js";
import { AudioSpool } from "./audio-spool.js";
import { CaptureReader } from "./capture-reader.js";
import {
  ASR_CHUNK_MS, ASR_FINISH_TIMEOUT_MS, ASR_MODEL_PATH, BYTES_PER_SAMPLE, CAPTURE_PATH, CHANNELS, DATA_DIR, FRAME_BYTES, FRAME_MS,
  SAMPLE_RATE, SHORT_FRAME_BYTES, SHORT_FRAME_MS, WS_PORT,
} from "./config.js";
import { exportSession } from "./export.js";
import { HotwordsStore } from "./hotwords-store.js";
import { measureLevel } from "./level-meter.js";
import { ManagedProcess } from "./process-manager.js";
import { PROTOCOL_VERSION, serverMessageSchema, type ClientMessage, type ServerMessage } from "./protocol.js";
import { loadLatestSessionRecords, TranscriptLog, type TranscriptLogRecord } from "./transcript-log.js";
import { Segmenter, type SegmenterAction, type VadState } from "./vad/segmenter.js";
import { SileroVad } from "./vad/silero.js";
import { SchedulerWsServer } from "./ws-server.js";

const LEVEL_INTERVAL_MS = 100;
const LAG_WARNING_MS = 10_000;
const CAPTURE_RESTART_WAIT_MS = 5_000;
const CAPTURE_RESTART_POLL_MS = 50;
const DEVICE_LIST_TIMEOUT_MS = 5_000;
const DEVICE_LIST_MAX_BYTES = 64 * 1024;
const SAMPLE_BYTES = CHANNELS * BYTES_PER_SAMPLE;

const execFileAsync = promisify(execFile);

type StateMessage = Extract<ServerMessage, { type: "state" }>;
type CaptureOptions = Extract<ClientMessage, { type: "session.start" }>;
type FinishAction = Extract<SegmenterAction, { type: "FINISH" }>;
type Source = { kind: "file"; path: string; fast: boolean } | {
  kind: "capture"; source: CaptureOptions["source"]; deviceId?: string; channel?: number;
  backup?: string;
};
type FrameMs = typeof FRAME_MS | typeof SHORT_FRAME_MS;

interface CliOptions {
  engine: "r2t2" | "mock";
  port: number;
  file?: string;
  fast: boolean;
  exitOnEof: boolean;
  hotwords?: string[];
}

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = { engine: "r2t2", port: WS_PORT, fast: false, exitOnEof: false };
  const value = (flag: string): string => {
    const next = args.shift();
    if (next === undefined || next.startsWith("--")) throw new Error(`${flag} requires a value`);
    return next;
  };
  while (args.length > 0) {
    const flag = args.shift();
    switch (flag) {
      case "--engine": {
        const engine = value(flag);
        if (engine !== "r2t2" && engine !== "mock") throw new Error("Expected --engine r2t2|mock");
        options.engine = engine;
        break;
      }
      case "--source": {
        const source = value(flag);
        if (!source.startsWith("file:") || source.length === "file:".length) {
          throw new Error("Expected --source file:<wav>");
        }
        options.file = source.slice("file:".length);
        break;
      }
      case "--port": {
        const port = value(flag);
        if (!/^\d+$/u.test(port) || Number(port) < 1 || Number(port) > 65_535) {
          throw new Error("--port must be an integer from 1 to 65535");
        }
        options.port = Number(port);
        break;
      }
      case "--hotwords":
        options.hotwords = value(flag).split(",");
        break;
      case "--fast":
        options.fast = true;
        break;
      case "--exit-on-eof":
        options.exitOnEof = true;
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }
  if (!options.file && (options.fast || options.exitOnEof)) {
    throw new Error("--fast and --exit-on-eof require --source file:<wav>");
  }
  return options;
}

async function readAt(file: FileHandle, size: number, position: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(buffer, offset, size - offset, position + offset);
    if (!bytesRead) throw new Error("Unexpected end of WAV file");
    offset += bytesRead;
  }
  return buffer;
}

async function wavData(file: FileHandle, signal: AbortSignal): Promise<{ start: number; size: number }> {
  const header = await readAt(file, 12, 0);
  if (header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8) !== "WAVE") {
    throw new Error("Expected a RIFF/WAVE file");
  }
  const end = header.readUInt32LE(4) + 8;
  if (end > (await file.stat()).size) throw new Error("Truncated WAV file");
  let hasPcmFormat = false;
  for (let offset = header.length; offset + 8 <= end;) {
    signal.throwIfAborted();
    const chunk = await readAt(file, 8, offset);
    const kind = chunk.toString("ascii", 0, 4);
    const size = chunk.readUInt32LE(4);
    const start = offset + chunk.length;
    if (start + size > end) throw new Error("Truncated WAV chunk");
    if (kind === "fmt ") {
      if (size < 16) throw new Error("Invalid WAV format chunk");
      const format = await readAt(file, 16, start);
      hasPcmFormat = format.readUInt16LE(0) === 1
        && format.readUInt16LE(2) === CHANNELS
        && format.readUInt32LE(4) === SAMPLE_RATE
        && format.readUInt16LE(12) === SAMPLE_BYTES
        && format.readUInt16LE(14) === BYTES_PER_SAMPLE * 8;
      if (!hasPcmFormat) throw new Error("WAV must use 16 kHz mono signed 16-bit PCM");
    }
    if (kind === "data") {
      if (!hasPcmFormat || size % SAMPLE_BYTES !== 0) throw new Error("Invalid WAV PCM data chunk");
      return { start, size };
    }
    offset = start + size + size % 2;
  }
  throw new Error("WAV data chunk is missing");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function startAdapter(adapter: AsrAdapter): Promise<void> {
  // The scheduler owns signal shutdown so a managed engine stays alive through the final flush.
  const signals = ["SIGINT", "SIGTERM"] as const;
  const previous = signals.map((name) => new Set(process.listeners(name)));
  try {
    return adapter.start();
  } finally {
    for (const [index, name] of signals.entries()) {
      for (const listener of process.listeners(name)) {
        if (!previous[index]?.has(listener)) process.off(name, listener);
      }
    }
  }
}

interface AudioSegment {
  segmentId: number;
  startedAtMs: number;
  offsetSec: number;
  durMs?: number;
}

interface ActiveSegment {
  guard: LiveGuard;
  frames: Buffer[];
  id: number;
  session: AsrSession;
  openedAt: number;
  offsetSec: number;
  audioIndex?: AudioSegment;
  nextSeq: number;
  audioBytes: number;
  failed: boolean;
}

class Recording {
  private readonly controller = new AbortController();
  private readonly segmenter = new Segmenter();
  readonly sessionId = randomUUID();
  readonly log = new TranscriptLog(this.sessionId);
  private readonly sessionsDir = join(DATA_DIR, "sessions");
  private readonly marker = join(this.sessionsDir, this.sessionId + ".pending");
  private incomplete = false;
  private readonly audioIndex = { sessionId: this.sessionId, audioStartedAtMs: 0, fallbackAtMs: undefined as number | undefined, segments: [] as AudioSegment[] };
  private pcm?: FileHandle;
  private spool?: AudioSpool;
  private offline = false;
  private audioOnly = false;
  private audioIndexDirty = false;
  private audioIndexWrite?: Promise<void>;
  private audioIndexTimer?: NodeJS.Timeout;
  private readonly frameBytes: number;
  private readonly lagFrames: number;
  private vad?: SileroVad;
  private capture?: ManagedProcess;
  private draining?: Promise<void>;
  private active?: ActiveSegment;
  private failure?: Error;
  private overflow = false;
  private logFailed = false;
  private lastLevelAt = -Infinity;
  private openedSegmentId = 0;
  readonly meeting = new Meeting();
  private vadState: VadState = "idle";
  private started = false;
  private abortDrain = false;

  constructor(
    private readonly adapter: AsrAdapter,
    private readonly hotwords: HotwordsStore,
    private readonly emit: (msg: ServerMessage) => void,
    private readonly updateState: (state: "running" | undefined, vad: VadState) => void,
    private readonly frameMs: FrameMs,
    private readonly mode: () => Mode,
    private readonly knowledge: KnowledgeStore,
    private readonly onEngineReady?: () => void,
  ) {
    this.frameBytes = frameMs === FRAME_MS ? FRAME_BYTES : SHORT_FRAME_BYTES;
    this.lagFrames = Math.floor(LAG_WARNING_MS / frameMs);
  }

  get nextSegmentId(): number {
    return this.openedSegmentId + 1;
  }

  stop(immediate = false): void {
    if (immediate) this.abortDrain = true;
    this.controller.abort();
    void this.capture?.stop();
  }

  async run(source: Source): Promise<void> {
    const { signal } = this.controller;
    try {
      try {
        this.vad = await SileroVad.create();
      } catch (error) {
        if (source.kind === "file") throw error;
        this.audioOnly = true;
        this.warn("AUDIO_ONLY", "语音检测不可用，仅录音。" + errorText(error));
      }
      this.offline = source.kind === "file" && source.fast;
      if (source.kind === "file") await this.startEngine();
      else void this.startEngine().catch((error: unknown) => {
        if (!signal.aborted) {
          this.audioOnly = true;
          this.incomplete = true;
          this.warn("ENGINE", "引擎启动失败，继续保存录音。" + errorText(error));
        }
      });
      if (!signal.aborted) {
        await this.openAudioCache();
        signal.throwIfAborted();
        if (source.kind === "file") await this.readFile(source);
        else await this.readCapture(source);
      }
    } catch (error) {
      if (!signal.aborted) this.fail(error);
    } finally {
      await this.capture?.stop().catch((error: unknown) => this.fail(error));
      // Sync raw PCM to disk before waiting on ASR drain/finish so a forced shutdown cannot lose audio.
      await this.pcm?.datasync().catch((error: unknown) => this.fail(error));
      await this.draining;
      try {
        if (!this.audioOnly || this.active) {
          await this.execute(this.segmenter.stop());
        }
      } catch (error) {
        this.fail(error);
      }
      if (this.active) {
        this.active.session.abort();
        this.active = undefined;
      }
      const cleanup = await Promise.allSettled([
        this.flushAudioIndex(true),
        this.pcm?.close(),
        this.logFailed ? this.log.close().catch(() => {}) : this.log.close(),
        this.vad?.dispose(),
      ]);
      for (const result of cleanup) {
        if (result.status === "rejected") this.fail(result.reason);
      }
    }
    if (this.failure) throw this.failure;
    if (this.pcm && !this.audioOnly && !this.incomplete) {
      await unlink(this.marker).catch((error: unknown) => this.warn("MARKER", errorText(error)));
    }
  }

  private async openAudioCache(): Promise<void> {
    await mkdir(this.sessionsDir, { recursive: true });
    const disk = await statfs(this.sessionsDir);
    if (disk.bavail * disk.bsize < SAMPLE_RATE * SAMPLE_BYTES * 4 * 3600) {
      this.warn("LOW_SPACE", "剩余空间不足以保存 4 小时原声，请及时清理磁盘。");
    }
    this.pcm = await open(join(this.sessionsDir, this.sessionId + ".pcm"), "wx+", 0o600);
    await writeFile(this.marker, this.sessionId, {mode: 0o600});
    this.spool = new AudioSpool(this.pcm, this.frameBytes);
  }

  private flushAudioIndex(immediate = false): Promise<void> | undefined {
    if (immediate && this.audioIndexTimer) {
      clearTimeout(this.audioIndexTimer);
      this.audioIndexTimer = undefined;
    }
    if (!this.pcm || !this.audioIndexDirty) return this.audioIndexWrite;
    if (immediate) {
      this.audioIndexWrite ??= this.writeAudioIndex().finally(() => {
        this.audioIndexWrite = undefined;
      });
      return this.audioIndexWrite;
    }
    if (!this.audioIndexTimer && !this.audioIndexWrite) {
      this.audioIndexTimer = setTimeout(() => {
        this.audioIndexTimer = undefined;
        void this.flushAudioIndex(true);
      }, 2_000);
      this.audioIndexTimer.unref();
    }
    return this.audioIndexWrite;
  }

  private async writeAudioIndex(): Promise<void> {
    const path = join(this.sessionsDir, `${this.sessionId}.audio.json`);
    while (this.audioIndexDirty) {
      this.audioIndexDirty = false;
      try {
        await writeFile(`${path}.tmp`, JSON.stringify(this.audioIndex));
        await rename(`${path}.tmp`, path);
      } catch (error) {
        this.audioIndexDirty = true;
        this.warn("AUDIO_INDEX", errorText(error));
        return;
      }
    }
  }

  private async startEngine(): Promise<void> {
    const { signal } = this.controller;
    let cancelStartup: (() => void) | undefined;
    const canceled = new Promise<void>((resolve) => {
      cancelStartup = () => resolve();
      signal.addEventListener("abort", cancelStartup, { once: true });
    });
    const starting = startAdapter(this.adapter).then(() => {
      this.onEngineReady?.();
    });
    try {
      await Promise.race([starting, canceled]);
    } finally {
      if (cancelStartup) signal.removeEventListener("abort", cancelStartup);
    }
  }

  private async readFile(source: Extract<Source, { kind: "file" }>): Promise<void> {
    const { signal } = this.controller;
    const file = await open(source.path, "r");
    try {
      const { start, size } = source.path.endsWith(".pcm")
        ? { start: 0, size: (await file.stat()).size }
        : await wavData(file, signal);
      if (size % SAMPLE_BYTES) throw new Error("Incomplete PCM sample");
      if (size === 0) return;
      const stream = file.createReadStream({
        start, end: start + size - 1, autoClose: false, highWaterMark: this.frameBytes, signal,
      });
      const reader = new CaptureReader(this.frameBytes);
      let nextFrameAt = performance.now();
      const feed = async (frame: Buffer): Promise<void> => {
        if (!source.fast) {
          const wait = nextFrameAt - performance.now();
          if (wait > 0) await delay(wait, undefined, { signal });
          nextFrameAt += this.frameMs;
        }
        signal.throwIfAborted();
        await this.enqueue(frame);
        if (source.fast) await this.draining;
      };
      for await (const chunk of stream as AsyncIterable<unknown>) {
        if (!Buffer.isBuffer(chunk)) throw new Error("WAV stream must yield bytes");
        for (const frame of reader.push(chunk)) await feed(frame);
      }
      if (!signal.aborted && reader.bufferedBytes > 0) {
        for (const frame of reader.push(Buffer.alloc(this.frameBytes - reader.bufferedBytes))) {
          await feed(frame);
        }
      }
    } finally {
      await file.close();
    }
  }

  private async readCapture(source: Extract<Source, { kind: "capture" }>): Promise<void> {
    const { signal } = this.controller;
    const args = ["--source", source.source, "--frame-ms", String(this.frameMs)];
    if (source.deviceId !== undefined) args.push("--device-id", source.deviceId);
    if (source.channel) args.push("--channel", String(source.channel));
    let child: ChildProcess | undefined;
    let detail = "";
    const capture = new ManagedProcess(CAPTURE_PATH, args, { stdio: ["ignore", "pipe", "pipe"] }, {
      onWarn: () => {
        if (signal.aborted || child?.exitCode === 2 || child?.exitCode === 3 || source.backup) return;
        if (!this.started && source.source === "mic" && child?.exitCode === 4) return;
        this.warn("CAPTURE_RESTARTING", (this.started ? "采集中断，正在重连。" : "尚未收到音频，正在重试。") + detail);
      },
      onFatal: () => this.fail(new Error((this.started ? "采集多次中断，已停止。" : "未采到音频，请刷新音源后重试。") + detail)),
    });
    this.capture = capture;
    capture.start();
    child = capture.current;
    const firstChild = child;
    while (!signal.aborted && child?.stdout && child.stderr) {
      const current = child;
      const { stdout, stderr } = child;
      const exit = new Promise<{ code: number | null; error?: Error }>((resolve) => {
        const onError = (error: Error): void => resolve({ code: null, error });
        current.once("error", onError);
        current.once("close", (code) => {
          current.off("error", onError);
          resolve({ code });
        });
      });
      const logs = createInterface({ input: stderr, crlfDelay: Infinity });
      detail = "";
      logs.on("line", (line) => {
        const error = this.captureDiagnostic(line);
        if (error) detail = error;
      });
      logs.on("error", (error) => {
        if (!signal.aborted) this.warn("CAPTURE_STREAM", errorText(error));
      });
      let lastFrame = performance.now();
      let ready = false;
      let received = false;
      logs.on("line", line => {
        if (line.includes('"READY"')) { ready = true; lastFrame = performance.now(); }
      });
      const watchdog = source.source === "mic" ? setInterval(() => {
        if (!ready || signal.aborted || current.exitCode !== null) return;
        if (performance.now() - lastFrame > (this.started ? 2000 : 8000)) {
          detail = "设备没有传输音频。";
          this.warn("NO_FRAMES", detail + "正在恢复采集。");
          current.kill("SIGKILL");
        }
      }, 500) : undefined;
      try {
        const reader = new CaptureReader(this.frameBytes);
        for await (const frame of reader.read(stdout)) {
          ready = true;
          lastFrame = performance.now();
          await this.enqueue(frame);
          if (!received && current !== firstChild && !this.failure) {
            this.warn("CAPTURE_RESUMED", "已恢复音频输入，请核对中断期间的录音。");
          }
          received = true;
        }
      } finally {
        clearInterval(watchdog);
      }
      const result = await exit.finally(() => logs.close());
      if (signal.aborted) return;
      if (result.error) throw result.error;
      if (result.code === 3) throw new Error(source.source === "mic"
        ? "无法访问麦克风，请在系统设置的隐私与安全性中允许麦克风访问。"
        : "请在系统设置中允许屏幕与系统音频录制。");
      if (source.backup && result.code !== 2) {
        await capture.stop();
        if (signal.aborted) return;
        this.audioIndex.fallbackAtMs = Date.now();
        this.audioIndexDirty = true;
        void this.flushAudioIndex();
        this.warn("BACKUP_MIC", (this.started ? "外部输入中断。" : "外部输入启动失败。") +
          "已改用内置麦克风，请检查电平。重新选择外接设备前请先停止。");
        return this.readCapture({ kind: "capture", source: "mic", deviceId: source.backup });
      }
      if (!this.started && source.source === "mic" && result.code === 4) {
        const reason = detail ? detail.replace(/。+$/u, "") + "。" : "";
        throw new Error("麦克风启动失败，未录到音频。" + reason + "请刷新音源并重新选择。");
      }
      if (result.code === 0 || result.code === 2) {
        throw new Error(`Audio capture exited with code ${result.code}`);
      }
      const deadline = performance.now() + CAPTURE_RESTART_WAIT_MS;
      const previous = child;
      do {
        await delay(CAPTURE_RESTART_POLL_MS, undefined, { signal });
        child = capture.current;
      } while ((!child || child === previous) && performance.now() < deadline);
      if (child === previous || !child) throw new Error("Audio capture restart timed out");
    }
    if (!signal.aborted) throw new Error("Audio capture stdout is unavailable");
  }

  private captureDiagnostic(line: string): string | undefined {
    console.error(line);
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof value === "object" && value !== null && "lvl" in value && value.lvl === "error"
      && "msg" in value && typeof value.msg === "string") return value.msg.slice(0, 200);
    if (typeof value === "object" && value !== null && "lvl" in value && value.lvl === "warn"
      && "code" in value && typeof value.code === "string" && "msg" in value && typeof value.msg === "string") {
      this.emit({ type: "warn", code: value.code, msg: value.msg });
    }
  }

  private async enqueue(frame: Buffer): Promise<void> {
    if (this.failure) return;
    const spool = this.spool;
    if (!spool) throw new Error("录音文件未打开");
    if (!this.started) this.audioIndex.audioStartedAtMs = Date.now();
    try {
      await spool.append(frame);
    } catch (error) {
      this.fail(new Error("原声写入失败，已停止采集，请检查磁盘。" + errorText(error)));
      throw error;
    }
    if (!this.started) {
      this.audioIndexDirty = true;
      void this.flushAudioIndex();
      this.started = true;
      this.updateState("running", this.vadState);
    }
    const now = performance.now();
    if (now - this.lastLevelAt >= LEVEL_INTERVAL_MS) {
      this.lastLevelAt = now;
      this.emit({ type: "level", ...measureLevel(frame), tsMs: Date.now() });
    }
    if (this.audioOnly) return;
    if (!this.overflow && spool.backlog > this.lagFrames) {
      this.overflow = true;
      this.warn("ASR_LAG", "字幕延迟超过 10 秒，原声仍在保存，转写将按顺序追赶。");
    }
    this.draining ??= this.drain(spool);
  }

  private async drain(spool: AudioSpool): Promise<void> {
    try {
      const vad = this.vad;
      if (!vad) throw new Error("VAD is unavailable");
      while (spool.backlog && !this.failure) {
        if (this.abortDrain || (this.controller.signal.aborted && !this.offline && spool.backlog > this.lagFrames)) {
          this.incomplete = true;
          this.warn("STOP_SKIPPED_BACKLOG", "仍有积压未转写完，原声已优先保存，请用「会后补转」补全。");
          break;
        }
        const frame = await spool.next();
        const probabilities = await vad.processFrame(frame);
        if (this.active?.failed) this.resetFailedSegment();
        await this.execute(this.segmenter.processFrame(frame, probabilities), frame);
        this.setVad(this.segmenter.vadState);
        if (!this.logFailed) await this.log.flush().catch((error: unknown) => this.logFailure(error));
      }
      if (this.overflow && !spool.backlog) {
        this.overflow = false;
        this.warn("ASR_CAUGHT_UP", "转写队列已追平。");
      }
    } catch (error) {
      this.audioOnly = true;
      if (this.offline) this.fail(error);
      else this.warn("AUDIO_ONLY", "转写中断，继续保存录音。" + errorText(error));
    } finally {
      this.draining = undefined;
    }
  }

  private async execute(actions: SegmenterAction[], frame?: Buffer): Promise<void> {
    for (const action of actions) {
      if (action.type === "OPEN") {
        const firstPush = actions.find((candidate) => candidate.type === "PUSH" && candidate.segmentId === action.segmentId);
        // The segmenter can start or rotate within a frame it has already cached.
        const frameSuffixBytes = frame && firstPush?.type === "PUSH"
          ? frame.byteOffset + frame.length - firstPush.pcm.byteOffset
          : 0;
        if (!await this.openSegment(action, frameSuffixBytes)) {
          this.resetFailedSegment();
          return;
        }
      } else if (action.type === "WARN") {
        this.warn(action.code, action.msg);
      } else {
        const segment = this.active;
        if (!segment || segment.id !== action.segmentId) throw new Error("ASR segment is out of sequence");
        if (action.type === "FINISH") {
          await this.finishSegment(segment, action);
        } else if (!segment.failed) {
          await this.pushSegmentAudio(segment, action.pcm, action.type === "TAIL_SILENCE");
        }
      }
      if (this.active?.failed) {
        this.resetFailedSegment();
        return;
      }
    }
  }

  private async openSegment(
    action: Extract<SegmenterAction, { type: "OPEN" }>, frameSuffixBytes: number,
  ): Promise<boolean> {
    const prerollBytes = action.preroll.reduce((sum, buffer) => sum + buffer.length, 0);
    const startByte = Math.max(0, (this.spool?.readBytes ?? 0) - prerollBytes - frameSuffixBytes);
    const offsetSec = startByte / (SAMPLE_RATE * SAMPLE_BYTES);
    if (this.active) throw new Error("An ASR segment is already open");
    this.openedSegmentId = action.segmentId;
    const { hotwords, background } = this.hotwords.get();
    const mode = this.mode();
    const { phase, context } = this.meeting.plan(mode, hotwords, background, this.knowledge.draftTerms());
    this.emit({ type: "meeting.status", mode, phase, verifier: verifierReady() });
    let session: AsrSession;
    try {
      session = await this.adapter.openSession({ language: "Chinese", chunkMs: this.frameMs, context });
    } catch (error) {
      this.warn("ASR_SESSION_ERROR", errorText(error));
      return false;
    }
    const segment: ActiveSegment = {
      guard: new LiveGuard(context), frames: [],
      id: action.segmentId, session, openedAt: Date.now(), offsetSec, nextSeq: 1, audioBytes: 0, failed: false,
    };
    this.active = segment;
    session.onDelta((text) => {
      if (this.active !== segment || segment.failed || !text) return;
      this.publishText(segment, segment.guard.push(text));
    });
    session.onError((error) => this.abortSegment(segment, error));
    for (const frame of action.preroll) {
      if (segment.failed) break;
      await this.pushSegmentAudio(segment, frame);
    }
    return true;
  }

  private async pushSegmentAudio(segment: ActiveSegment, pcm: Buffer, tailSilence = false): Promise<void> {
    try {
      await segment.session.pushAudio(pcm);
      if (!tailSilence) {
        segment.audioBytes += pcm.length;
        segment.frames.push(pcm);
      }
    } catch (error) {
      this.abortSegment(segment, error);
    }
  }

  private abortSegment(segment: ActiveSegment, error: unknown): void {
    if (this.active !== segment || segment.failed) return;
    segment.failed = true;
    segment.session.abort();
    this.warn("ASR_SESSION_ERROR", errorText(error));
  }

  private resetFailedSegment(): void {
    // Reset VAD onset without sending END to a transport that was already aborted.
    this.segmenter.stop();
    const segment = this.active;
    if (segment) {
      this.closeSegment(segment, "stop", segment.audioBytes * 1000 / (SAMPLE_RATE * SAMPLE_BYTES));
    }
  }

  private publishText(segment: ActiveSegment, text: string,
    repair?: { reason: string; original: string; alternate: string }): void {
    if (!text) return;
    const tsMs = Date.now();
    this.ensureSegmentStart(segment, tsMs);
    this.record({ type: "transcript.delta", segmentId: segment.id, seq: segment.nextSeq++, text, tsMs,
      ...(repair ? { repair } : {}) });
  }

  private async finalizeText(segment: ActiveSegment): Promise<void> {
    const { guard, frames } = segment;
    this.publishText(segment, guard.push("", true));
    if (!guard.reason) {
      this.meeting.observe(guard.raw);
      return;
    }
    let plain = "", alternate = "";
    if (!this.abortDrain && frames.length) {
      const timeout = this.controller.signal.aborted ? 4000 : 15_000;
      const attempts = await Promise.allSettled([
        retryPlain(this.adapter, frames, this.frameMs, timeout),
        verifyAudio(Buffer.concat(frames), AbortSignal.timeout(timeout)),
      ]);
      if (attempts[0].status === "fulfilled") plain = attempts[0].value;
      if (attempts[1].status === "fulfilled") alternate = attempts[1].value;
    }
    const ok = plain && !anomaly(plain, guard.context);
    if (!ok) {
      this.incomplete = true;
      this.warn("REVIEW_AUDIO", "异常片段未能可靠恢复，请核听原声或会后补转。");
    }
    this.publishText(segment, ok ? plain : "【异常片段，待核听】",
      { reason: guard.reason, original: guard.raw, alternate });
    if (ok) this.meeting.observe(plain);
  }

  private async finishSegment(segment: ActiveSegment, action: FinishAction): Promise<void> {
    if (action.reason !== "stop") this.setVad(action.reason === "pause" ? "pausing" : "rotating");
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        segment.session.finish(),
        new Promise<never>((_, reject) => {
          const timeoutMs = this.abortDrain ? 4_000 : this.offline ? ASR_FINISH_TIMEOUT_MS : 30_000;
          timer = setTimeout(() => reject(new Error("Timed out waiting for final transcription")), timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      if (!segment.failed) await this.finalizeText(segment);
    } catch (error) {
      this.abortSegment(segment, error);
    } finally {
      clearTimeout(timer);
      this.closeSegment(segment, action.reason, action.durMs);
    }
  }

  private closeSegment(segment: ActiveSegment, reason: FinishAction["reason"], durMs: number): void {
    this.ensureSegmentStart(segment, segment.openedAt);
    if (segment.audioIndex) {
      segment.audioIndex.durMs = durMs;
      this.audioIndexDirty = true;
      void this.flushAudioIndex();
    }
    this.record({ type: "segment.end", segmentId: segment.id, reason, durMs });
    this.active = undefined;
  }

  private ensureSegmentStart(segment: ActiveSegment, tsMs: number): void {
    if (segment.nextSeq !== 1) return;
    if (this.pcm) {
      segment.audioIndex = { segmentId: segment.id, startedAtMs: tsMs, offsetSec: segment.offsetSec };
      this.audioIndex.segments.push(segment.audioIndex);
      this.audioIndexDirty = true;
      void this.flushAudioIndex();
    }
    this.record({ type: "segment.start", segmentId: segment.id, tsMs,
      recordingId: this.sessionId, offsetSec: segment.offsetSec });
  }

  private record(record: TranscriptLogRecord): void {
    if (!this.logFailed) void this.log.append(record).catch((error: unknown) => this.logFailure(error));
    this.emit(record);
  }

  private logFailure(error: unknown): void {
    if (this.logFailed) return;
    this.logFailed = true;
    this.incomplete = true;
    this.warn("LOG_ERROR", "文字记录写入失败，请检查磁盘并保留原声。" + errorText(error));
  }

  private setVad(vad: VadState): void {
    if (vad === this.vadState) return;
    this.vadState = vad;
    this.updateState(undefined, vad);
  }

  private warn(code: string, msg: string): void {
    if (code === "ASR_SESSION_ERROR") {
      this.incomplete = true;
      if (this.offline) this.fail(new Error(msg));
      else msg = "部分转写未完成，原声已保留，请会后补转。" + msg;
    }
    console.error(`[warn] ${code} ${msg}`);
    this.emit({ type: "warn", code, msg });
  }

  private fail(error: unknown): void {
    this.failure ??= error instanceof Error ? error : new Error(String(error));
    this.stop();
  }
}

class Scheduler {
  private readonly proof = new ProofService(status => this.ws.broadcast({ type: "proof.status", status }));
  private readonly proofLlmStore = new ProofLlmStore();
  private readonly proofLlm: ProofLlmService;
  private readonly knowledge = new KnowledgeStore();
  private readonly captionStyleStore = new CaptionStyleStore();
  private readonly hotwords = new HotwordsStore();
  private mode: Mode = "auto";
  private learning = Promise.resolve();
  private readonly adapter: AsrAdapter;
  private readonly ws: SchedulerWsServer;
  private readonly shutdownSignal = new AbortController();
  private readonly restoredClients = new WeakSet<WebSocket>();
  private recovery?: { controller: AbortController; task: Promise<void> };
  private recoveryStatus?: RecoveryStatus;
  private recording?: Recording;
  private recordingTask?: Promise<void>;
  private builtIn?: string;
  private devicesTask?: Promise<Extract<ServerMessage, { type: "devices" }>>;
  private shutdownTask?: Promise<void>;
  private hasTranscript = false;
  private warmedUp = false;
  private warmupFailure?: string;
  private state: StateMessage = { type: "state", state: "idle", vad: "idle" };

  constructor(private readonly options: CliOptions) {
    this.adapter = options.engine === "mock" ? new MockAsrAdapter() : new R2T2Adapter();
    this.ws = new SchedulerWsServer((ws, msg) => this.handle(ws, msg), options.port);
    this.proofLlm = new ProofLlmService(this.proofLlmStore.get(), () => {
      this.ws.broadcast(this.proofLlmConfigMessage());
      this.syncProofProcess();
    });
  }

  async start(): Promise<void> {
    process.on("SIGINT", this.onSignal);
    process.on("SIGTERM", this.onSignal);
    const { background } = this.hotwords.load();
    if (this.options.hotwords) this.hotwords.set({ hotwords: this.options.hotwords, background });
    try {
      this.proofLlm.updateConfig(this.proofLlmStore.load());
    } catch (error) {
      console.error("[scheduler] failed to load proof-llm config:", error);
    }
    try {
      const kb = this.knowledge.load();
      console.error(`[scheduler] knowledge loaded: ${kb.totalEntries} entries (${kb.files.length} files, pinyin=${kb.pinyinReady})`);
    } catch (error) {
      console.error("[scheduler] failed to load knowledge base:", error);
    }
    try {
      this.captionStyleStore.load();
    } catch (error) {
      console.error("[scheduler] failed to load caption-style config:", error);
    }
    await this.ws.start();
    if (this.shutdownSignal.signal.aborted) return;
    console.error(`[scheduler] listening on port ${this.options.port}`);
    if (!this.options.exitOnEof) {
      this.warmUp();
      this.syncProofProcess();
    }
    if (this.options.file) {
      const task = this.startRecording({ kind: "file", path: this.options.file, fast: this.options.fast }, SHORT_FRAME_MS);
      if (this.options.exitOnEof) {
        await task;
        await this.shutdown();
      }
    }
  }

  private syncProofProcess(): void {
    if (this.options.exitOnEof || this.shutdownSignal.signal.aborted) return;
    const llm = this.proofLlm.getState();
    if (llm.config.enabled && llm.status !== "error") {
      if (this.proof.status === "loading" || this.proof.status === "ready") {
        this.proof.close(true);
      }
    } else if (this.proof.status === "missing") {
      this.proof.start();
    }
  }

  private markEngineReady(): void {
    if (this.shutdownSignal.signal.aborted || this.recovery) return;
    this.warmupFailure = undefined;
    if (!this.warmedUp) {
      this.warmedUp = true;
      this.ws.broadcast({ type: "warmup", ready: true });
    }
  }

  private warmUp(): void {
    this.warmupFailure = undefined;
    void startAdapter(this.adapter).then(() => {
      this.markEngineReady();
    }).catch((error: unknown) => {
      if (!this.shutdownSignal.signal.aborted) {
        this.warmupFailure = "引擎预热失败，请检查模型。" + errorText(error);
        this.ws.broadcast({ type: "warn", code: "ENGINE", msg: this.warmupFailure });
        console.error(`[scheduler] engine warmup failed: ${errorText(error)}`);
      }
    });
  }

  private publishRecovery(status: RecoveryStatus): void {
    this.recoveryStatus = status;
    this.ws.broadcast(status);
  }

  private async recover(id: string, signal: AbortSignal): Promise<void> {
    const context = ""; // Independent recovery should not repeat the live prompt.
    const running = (percent: number) => this.publishRecovery({
      type: "recovery.status", phase: "running", id, percent,
      message: percent ? "正在补转" : "正在切换到补转模式",
    });
    this.warmedUp = false;
    this.ws.broadcast({ type: "warmup", ready: false });
    running(0);
    let outcome: RecoveryStatus;
    try {
      await this.adapter.stop();
      signal.throwIfAborted();
      const path = await recoverRecording(id, context, startAdapter, signal, running);
      outcome = { type: "recovery.status", phase: "done", id, percent: 100, path,
        message: "补转完成，已保留现场稿和原音" };
    } catch (error) {
      if (!signal.aborted) console.error("[recovery]", error);
      outcome = { type: "recovery.status", phase: signal.aborted ? "cancelled" : "failed", id, percent: 0,
        message: signal.aborted ? "已取消，原音已保留" : "补转失败。请确认录音完整且有人声，或退出后使用镜像中的补转工具。" };
    }
    this.recovery = undefined;
    if (!this.shutdownSignal.signal.aborted) {
      this.warmUp();
      this.publishRecovery(outcome);
    }
  }

  shutdown(): Promise<void> {
    return this.shutdownTask ??= this.close();
  }

  private async close(): Promise<void> {
    try {
      this.shutdownSignal.abort();
      this.proof.close();
      this.proofLlm.close();
      await this.learning;
      this.recovery?.controller.abort();
      await this.recovery?.task;
      await this.stopRecording(true);
      await this.devicesTask?.catch(() => {});
      await this.ws.close();
    } finally {
      await this.adapter.stop().catch(() => {});
      process.off("SIGINT", this.onSignal);
      process.off("SIGTERM", this.onSignal);
    }
  }

  private readonly onSignal = (signal: "SIGINT" | "SIGTERM"): void => {
    process.exitCode ??= signal === "SIGINT" ? 130 : 143;
    void this.shutdown().catch(reportFailure);
  };

  private async handle(ws: WebSocket, message: ClientMessage): Promise<void> {
    if (this.shutdownSignal.signal.aborted) return;
    switch (message.type) {
      case "meeting.set":
        this.mode = message.mode;
        this.ws.broadcast(this.meetingStatus());
        break;
      case "draft.check":
        this.ws.send(ws, { type: "draft.result", requestId: message.requestId,
          edits: [
            ...this.knowledge.nameSuggestions(message.text, this.hotwords.get().hotwords),
            ...this.knowledge.draftCorrections(message.text),
          ] });
        break;
      case "learning.edit": {
        const root = join(DATA_DIR, "learning");
        const row = JSON.stringify({ ...message, at: Date.now() }) + "\n";
        this.learning = this.learning.then(async () => {
          await mkdir(root, { mode: 0o700, recursive: true });
          await appendFile(join(root, "confirmed.jsonl"), row, { mode: 0o600 });
        }).catch(() => this.ws.send(ws, { type: "warn", code: "LEARNING", msg: "本次校对未写入本机记录" }));
        await this.learning;
        break;
      }
      case "proof.check":
        this.proof.submit({
          text: message.text, final: message.final, words: this.hotwords.get().hotwords,
          done: edits => this.ws.send(ws, { type: "proof.result", requestId: message.requestId, edits }),
        });
        break;
      case "proof.llm.get":
        this.ws.send(ws, this.proofLlmConfigMessage());
        break;
      case "proof.llm.set": {
        const saved = this.proofLlmStore.set({
          enabled: message.enabled,
          baseUrl: message.baseUrl,
          model: message.model,
          apiKey: message.apiKey,
        });
        this.proofLlm.updateConfig(saved);
        break;
      }
      case "proof.llm.test": {
        const result = await testLlmConnection({
          baseUrl: message.baseUrl,
          model: message.model,
          apiKey: message.apiKey,
        });
        this.ws.send(ws, {
          type: "proof.llm.test.result",
          ok: result.ok,
          models: result.models,
          ...(result.activeModel ? { activeModel: result.activeModel } : {}),
          message: result.message,
        });
        break;
      }
      case "proof.llm.check": {
        const hw = this.hotwords.get();
        const knowledge = this.knowledge.retrieve({
          current: message.current,
          context: [...message.context, message.previous ?? ""],
          hotwords: hw.hotwords,
        });
        this.proofLlm.submit({
          context: message.context,
          previous: message.previous,
          current: message.current,
          hotwords: hw.hotwords,
          background: hw.background,
          knowledge,
          done: (result) => this.ws.send(ws, {
            type: "proof.llm.result",
            requestId: message.requestId,
            ok: result.ok,
            currentEdits: result.currentEdits,
            previousEdits: result.previousEdits,
            ...(result.detail ? { detail: result.detail } : {}),
          }),
        });
        break;
      }
      case "knowledge.get":
        this.ws.send(ws, this.knowledgeStatusMessage());
        break;
      case "knowledge.reload":
        this.knowledge.load();
        this.ws.broadcast(this.knowledgeStatusMessage());
        break;
      case "knowledge.importDraft":
        this.knowledge.importDraft(message.filename, message.content);
        this.ws.broadcast(this.knowledgeStatusMessage());
        break;
      case "knowledge.clearDraft":
        this.knowledge.clearDraft();
        this.ws.broadcast(this.knowledgeStatusMessage());
        break;
      case "hello":
        this.ws.send(ws, {
          type: "hello.ok",
          v: PROTOCOL_VERSION,
          engine: {
            name: this.options.engine === "mock" ? "mock" : "Confucius4-R2T2",
            quant: this.options.engine === "r2t2" && /f16/i.test(ASR_MODEL_PATH) ? "F16" : "Q8_0",
          },
          state: this.state.state,
        });
        this.ws.send(ws, this.state);
        this.ws.send(ws, { type: "proof.status", status: this.proof.status });
        this.ws.send(ws, this.proofLlmConfigMessage());
        this.ws.send(ws, this.knowledgeStatusMessage());
        this.ws.send(ws, { type: "caption.style", ...this.captionStyleStore.get() });
        this.ws.send(ws, { type: "warmup", ready: this.warmedUp });
        this.ws.send(ws, this.hotwordsMessage());
        this.ws.send(ws, this.meetingStatus());
        if (this.recoveryStatus) this.ws.send(ws, this.recoveryStatus);
        await this.restoreTranscript(ws);
        if (this.warmupFailure) this.ws.send(ws, { type: "warn", code: "ENGINE", msg: this.warmupFailure });
        if (!this.recording) {
          const dir = join(DATA_DIR, "sessions");
          await mkdir(dir, { recursive: true });
          const disk = await statfs(dir);
          if (disk.bavail * disk.bsize < SAMPLE_RATE * SAMPLE_BYTES * 4 * 3600) {
            this.ws.send(ws, { type: "warn", code: "LOW_SPACE", msg: "磁盘空间不足 4 小时录音，请清理磁盘。" });
          }
          const pending = (await readdir(dir)).filter(name => name.endsWith(".pending"));
          if (pending.length) this.ws.send(ws, { type: "warn", code: "RECOVER",
            msg: "有录音可能未完整转写，请在侧栏用「会后补转」恢复。" });
        }
        break;
      case "devices.list":
        this.ws.send(ws, await this.listDevices());
        break;
      case "recovery.list":
        this.ws.send(ws, await recentRecordings());
        break;
      case "recovery.start": {
        if (this.options.engine !== "r2t2" || this.recording || this.recovery || !this.warmedUp) {
          this.ws.send(ws, { type: "error", code: "RECOVERY_BUSY", msg: "请等待录音、补转或引擎预热结束。" });
          break;
        }
        const controller = new AbortController();
        this.recovery = { controller, task: this.recover(message.id, controller.signal) };
        break;
      }
      case "recovery.cancel":
        this.recovery?.controller.abort();
        break;
      case "session.start":
        if (this.recovery) {
          this.ws.send(ws, { type: "error", code: "RECOVERY_BUSY", msg: "请先取消补转，再开始录音。" });
          break;
        }
        if (this.recording) {
          this.ws.send(ws, { type: "error", code: "SESSION_ACTIVE", msg: "A recording is already active" });
          break;
        }
        void this.startRecording({
          kind: "capture", source: message.source, deviceId: message.deviceId, channel: message.channel,
          backup: message.source === "mic" && message.fallback && message.deviceId && message.deviceId !== this.builtIn
            ? this.builtIn : undefined,
        }, message.frameMs ?? ASR_CHUNK_MS);
        break;
      case "session.stop":
        await this.stopRecording();
        break;
      case "hotwords.get":
        this.ws.send(ws, this.hotwordsMessage());
        break;
      case "caption.style.set": {
        const saved = this.captionStyleStore.set({
          fontSize: message.fontSize,
          maxLines: message.maxLines,
          maxChars: message.maxChars,
          fontPreset: message.fontPreset,
        });
        this.ws.broadcast({ type: "caption.style", ...saved });
        break;
      }
      case "hotwords.set":
        this.hotwords.set({ hotwords: message.hotwords, background: message.background });
        this.ws.broadcast(this.hotwordsMessage());
        break;
      case "export.request": {
        const recording = this.recording;
        const sessionId = message.sessionId || "latest";
        try {
          await recording?.log.flush();
          const { path } = await exportSession({
            sessionId: sessionId === "latest" ? recording?.sessionId ?? "latest" : sessionId,
            format: message.format,
          });
          this.ws.send(ws, { type: "export.ready", path });
        } catch (error) {
          this.ws.send(ws, { type: "error", code: "EXPORT_FAILED", msg: errorText(error) });
        }
        break;
      }
    }
  }

  private async restoreTranscript(ws: WebSocket): Promise<void> {
    const canRestore = (): boolean => this.state.state === "idle" && !this.recording && !this.hasTranscript
      && !this.restoredClients.has(ws) && !this.shutdownSignal.signal.aborted;
    if (!canRestore()) return;

    const records = await loadLatestSessionRecords(undefined, join(DATA_DIR, "exports"));
    if (!canRestore()) return;
    this.restoredClients.add(ws);
    for (const record of records) {
      if (record.type !== "hotwords") this.ws.send(ws, record);
    }
  }

  private listDevices(): Promise<Extract<ServerMessage, { type: "devices" }>> {
    return this.devicesTask ??= this.readDevices().finally(() => {
      this.devicesTask = undefined;
    });
  }

  private async readDevices(): Promise<Extract<ServerMessage, { type: "devices" }>> {
    const { stdout } = await execFileAsync(CAPTURE_PATH, ["--list-devices"], {
      signal: this.shutdownSignal.signal,
      timeout: DEVICE_LIST_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: DEVICE_LIST_MAX_BYTES,
    });
    const value: unknown = JSON.parse(stdout);
    if (typeof value !== "object" || value === null || !("devices" in value)) {
      throw new Error("Invalid capture device list");
    }
    const parsed = serverMessageSchema.safeParse({ type: "devices", devices: value.devices });
    if (!parsed.success || parsed.data.type !== "devices") throw new Error("Invalid capture device list");
    this.builtIn = parsed.data.devices.find((device) => device.builtIn && device.kind === "input")?.id;
    return parsed.data;
  }

  private proofLlmConfigMessage(): Extract<ServerMessage, { type: "proof.llm.config" }> {
    const state = this.proofLlm.getState();
    return {
      type: "proof.llm.config",
      ...state.config,
      status: state.status,
      ...(state.activeModel ? { activeModel: state.activeModel } : {}),
      ...(state.detail ? { detail: state.detail } : {}),
    };
  }

  private knowledgeStatusMessage(): Extract<ServerMessage, { type: "knowledge.status" }> {
    return {
      type: "knowledge.status",
      ...this.knowledge.getStatus(),
    };
  }

  private meetingStatus(): ServerMessage {
    return { type: "meeting.status", mode: this.mode, verifier: verifierReady(),
      phase: this.mode === "auto" ? this.recording?.meeting.phase ?? "host" : this.mode };
  }

  private hotwordsMessage(): ServerMessage {
    return {
      type: "hotwords", ...this.hotwords.get(), appliesFromSegment: this.recording?.nextSegmentId ?? 1,
    };
  }

  private startRecording(source: Source, frameMs: FrameMs): Promise<void> {
    const recording = new Recording(
      this.adapter,
      this.hotwords,
      (message) => {
        if (message.type === "transcript.delta") this.hasTranscript = true;
        this.ws.broadcast(message);
      },
      (state, vad) => {
        if (this.state.state !== "stopping") this.setState(state ?? this.state.state, vad);
      },
      frameMs,
      () => this.mode,
      this.knowledge,
      () => this.markEngineReady(),
    );
    this.recording = recording;
    this.setState("starting");
    this.recordingTask = recording.run(source).then(() => {
      this.setState("idle");
      if (source.kind === "file") console.error("[scheduler] file processing finished");
    }, (error: unknown) => {
      const msg = errorText(error);
      console.error(`[error] ${msg}`);
      this.ws.broadcast({ type: "error", code: "SESSION_FAILED", msg });
      this.setState("error");
      if (source.kind === "file" && this.options.exitOnEof) process.exitCode ??= 1;
    }).finally(() => {
      this.recording = undefined;
      this.recordingTask = undefined;
    });
    return this.recordingTask;
  }

  private async stopRecording(immediate = false): Promise<void> {
    if (this.recording) {
      this.setState("stopping", this.state.vad);
      this.recording.stop(immediate);
      await this.recordingTask;
    }
    this.setState("idle");
  }

  private setState(state: StateMessage["state"], vad: VadState = "idle"): void {
    if (state === this.state.state && vad === this.state.vad) return;
    this.state = { type: "state", state, vad };
    this.ws.broadcast(this.state);
  }
}

async function main(): Promise<void> {
  const scheduler = new Scheduler(parseArgs(process.argv.slice(2)));
  try {
    await scheduler.start();
  } catch (error) {
    await scheduler.shutdown();
    throw error;
  }
}

function reportFailure(error: unknown): void {
  process.exitCode = 1;
  console.error(`[error] ${errorText(error)}`);
}

void main().catch(reportFailure);
