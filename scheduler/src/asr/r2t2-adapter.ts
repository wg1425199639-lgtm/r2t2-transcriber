import { randomUUID } from "node:crypto";
import { wavHeader } from "../wav.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import {
  ASR_CHUNK_MS, ASR_FINISH_TIMEOUT_MS, ASR_HOST, ASR_MODEL_PATH, ASR_PORT, ASR_SERVER_PATH,
  ASR_UNFIXED_CHUNK_NUM, ASR_UNFIXED_TOKEN_NUM, BYTES_PER_SAMPLE,
  BATCH_MAX_BYTES, CHANNELS, FRAME_BYTES, MAX_PROMPT_CHARS, SAMPLE_FORMAT, SAMPLE_RATE,
  TAIL_SILENCE_BYTES,
} from "../config.js";
import { ManagedProcess } from "../process-manager.js";
import type { AsrAdapter, AsrSession, AsrSessionOptions } from "./adapter.js";

// Some final snapshots revise an early homophone but share a long, stable
// suffix with the stream. Keep already displayed words and append only new audio.
export function finalDelta(emitted: string, snapshot: string): string {
  if (snapshot.startsWith(emitted)) return snapshot.slice(emitted.length);
  if (emitted.startsWith(snapshot)) return "";
  let prefix = 0;
  for (const character of snapshot) {
    if (!emitted.startsWith(character, prefix)) break;
    prefix += character.length;
  }
  const stableEnd = Array.from(emitted.slice(prefix)).slice(-6);
  if (stableEnd.length === 6 && snapshot.slice(0, emitted.length).endsWith(stableEnd.join(""))) {
    return snapshot.slice(emitted.length);
  }
  return snapshot.slice(prefix);
}

export function waitForDrain(req: Pick<http.ClientRequest, "once" | "off">): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      req.off("drain", ready);
      req.off("error", fail);
      req.off("close", closed);
    };
    const ready = (): void => { cleanup(); resolve(); };
    const fail = (error: Error): void => { cleanup(); reject(error); };
    const closed = (): void => fail(new Error("ASR transport closed during PCM write"));
    const timer = setTimeout(() => fail(new Error("ASR transport stalled during PCM write")), 30_000);
    req.once("drain", ready);
    req.once("error", fail);
    req.once("close", closed);
  });
}

const MODEL_ID = "r2t2-stream";
const ENGINE_ADDRESS = { hostname: ASR_HOST, port: ASR_PORT, agent: false } as const;
const ENGINE_KEEPALIVE_AGENT = new http.Agent({ keepAlive: true, maxSockets: 2 });
const STARTUP_TIMEOUT_MS = 60_000;
const MAX_HEALTH_BYTES = 16 * 1024;
const MAX_SSE_CHARS = 1024 * 1024;
const MAX_QUEUED_PCM_BYTES = FRAME_BYTES * 32;
const PCM_SAMPLE_BYTES = CHANNELS * BYTES_PER_SAMPLE;
const SSE_SEPARATOR = /\r?\n\r?\n/;
const TAIL_SILENCE = Buffer.alloc(TAIL_SILENCE_BYTES);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function checkHealth(signal: AbortSignal, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request({ hostname: ASR_HOST, port: ASR_PORT, agent: ENGINE_KEEPALIVE_AGENT, path: "/health", signal }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > MAX_HEALTH_BYTES) req.destroy();
      });
      res.on("error", () => complete(false));
      res.on("close", () => complete(false));
      res.on("end", () => {
        try {
          const health: unknown = JSON.parse(body);
          complete(res.statusCode === 200 && isObject(health) && health.status === "ok");
        } catch {
          complete(false);
        }
      });
    });
    const timer = setTimeout(() => req.destroy(), timeoutMs);
    function complete(healthy: boolean): void {
      clearTimeout(timer);
      resolve(healthy);
    }
    req.on("error", () => complete(false));
    req.on("close", () => complete(false));
    req.end();
  });
}

class R2T2Session implements AsrSession {
  private request?: http.ClientRequest;
  private response?: http.IncomingMessage;
  private readonly decoder = new StringDecoder("utf8");
  private pendingSse = "";
  private emittedText = "";
  private trailingSilenceBytes = 0;
  private finishTimer?: NodeJS.Timeout;
  private finishing = false;
  private deltaCallback?: (text: string) => void;
  private finalCallback?: (text: string) => void;
  private errorCallback?: (error: Error) => void;
  private resolveCompletion!: () => void;
  private rejectCompletion!: (error: Error) => void;
  private readonly completion = new Promise<void>((resolve, reject) => {
    this.resolveCompletion = resolve;
    this.rejectCompletion = reject;
  });

  constructor(options: AsrSessionOptions, private releaseSlot: (() => void) | undefined) {
    const query = new URLSearchParams({
      model: MODEL_ID,
      sample_rate: String(SAMPLE_RATE),
      channels: String(CHANNELS),
      sample_format: SAMPLE_FORMAT,
      language: options.language,
    });
    const prompt = options.context.replace(/\s+/gu, " ").trim()
      .slice(0, MAX_PROMPT_CHARS).replace(/[\uD800-\uDBFF]$/u, "");
    if (prompt) query.set("prompt", prompt);

    // Transport accepts either caller frame size. The model chunk size is set at launch.
    const req = http.request({
      ...ENGINE_ADDRESS,
      method: "POST",
      path: `/v1/audio/transcriptions/live?${query}`,
      headers: { "Transfer-Encoding": "chunked", Accept: "text/event-stream" },
    }, (res) => this.receive(res));
    this.request = req;

    // Transport failures can precede the caller's first finish().
    void this.completion.catch(() => {});
    req.once("socket", (socket) => {
      socket.setNoDelay(true);
      socket.setTimeout(0);
    });
    req.on("error", (error) => this.fail(error));
    req.once("close", () => this.fail(new Error("R2T2 connection closed before completion")));
    req.flushHeaders();
  }

  pushAudio(pcm: Buffer): void | Promise<void> {
    const req = this.request;
    if (!req || this.finishing) throw new Error("R2T2 session is no longer accepting audio");
    if (pcm.length % PCM_SAMPLE_BYTES !== 0) {
      throw new Error("R2T2 PCM must contain complete samples");
    }
    if (req.writableLength + pcm.length > MAX_QUEUED_PCM_BYTES) {
      const error = new Error("R2T2 PCM write queue exceeded its limit");
      this.fail(error);
      throw error;
    }

    let trailingZeros = 0;
    while (trailingZeros < Math.min(pcm.length, TAIL_SILENCE_BYTES)
      && pcm[pcm.length - trailingZeros - 1] === 0) {
      trailingZeros++;
    }
    if (trailingZeros === pcm.length) trailingZeros += this.trailingSilenceBytes;
    trailingZeros -= trailingZeros % PCM_SAMPLE_BYTES;
    this.trailingSilenceBytes = Math.min(TAIL_SILENCE_BYTES, trailingZeros);
    // Wait only on the inference side. The recorder keeps appending to AudioSpool.
    if (!req.write(pcm)) return waitForDrain(req);
  }

  finish(): Promise<void> {
    const req = this.request;
    if (req && !this.finishing) {
      this.finishing = true;
      this.finishTimer = setTimeout(() => {
        this.fail(new Error("R2T2 timed out waiting for final transcription"));
      }, ASR_FINISH_TIMEOUT_MS);
      const missingSilenceBytes = TAIL_SILENCE_BYTES - this.trailingSilenceBytes;
      if (missingSilenceBytes > 0) {
        req.write(TAIL_SILENCE.subarray(0, missingSilenceBytes));
      }
      req.end();
    }
    return this.completion;
  }

  abort(): void {
    this.fail(new Error("R2T2 session aborted"), false);
  }

  onDelta(cb: (text: string) => void): void {
    if (this.request) this.deltaCallback = cb;
  }

  onFinal(cb: (text: string) => void): void {
    if (this.request) this.finalCallback = cb;
  }

  onError(cb: (error: Error) => void): void {
    if (this.request) this.errorCallback = cb;
  }

  private receive(res: http.IncomingMessage): void {
    res.on("error", (error) => this.fail(error));
    if (!this.request) {
      res.destroy();
      return;
    }
    this.response = res;
    if (res.statusCode !== 200) {
      this.fail(new Error(`R2T2 returned HTTP ${res.statusCode}`));
      return;
    }
    res.on("data", (chunk: Buffer) => this.readSse(this.decoder.write(chunk)));
    res.once("end", () => {
      this.readSse(this.decoder.end());
      this.fail(new Error("R2T2 SSE ended without a completion event"));
    });
  }

  private readSse(chunk: string): void {
    if (!this.request) return;
    this.pendingSse += chunk;
    let separator = SSE_SEPARATOR.exec(this.pendingSse);
    while (separator && this.request) {
      if (separator.index > MAX_SSE_CHARS) break;
      const frame = this.pendingSse.slice(0, separator.index);
      this.pendingSse = this.pendingSse.slice(separator.index + separator[0].length);
      try {
        this.readFrame(frame);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
      separator = SSE_SEPARATOR.exec(this.pendingSse);
    }
    if (this.pendingSse.length > MAX_SSE_CHARS) {
      this.fail(new Error("R2T2 SSE frame exceeded its limit"));
    }
  }

  private readFrame(frame: string): void {
    const lines = frame.split(/\r?\n/);
    const data = lines.filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    if (lines.some((line) => /^event: ?error$/.test(line))) {
      throw new Error(`R2T2 SSE error: ${data}`);
    }
    if (!data) return;
    if (data === "[DONE]") {
      this.complete(this.emittedText);
      return;
    }

    const event: unknown = JSON.parse(data);
    if (!isObject(event)) throw new Error("Invalid R2T2 SSE payload");
    switch (event.type) {
      case "transcript.text.delta":
        if (typeof event.delta !== "string") throw new Error("Invalid R2T2 delta");
        this.emitDelta(event.delta);
        break;
      case "transcript.text.done":
        if (typeof event.text !== "string") throw new Error("Invalid R2T2 final text");
        this.complete(event.text);
        break;
      case "error":
        throw new Error(`R2T2 SSE error: ${data}`);
    }
  }

  private emitDelta(text: string): void {
    if (!text) return;
    if (this.emittedText.length + text.length > MAX_SSE_CHARS) {
      throw new Error("R2T2 transcript exceeded its limit");
    }
    this.emittedText += text;
    this.deltaCallback?.(text);
  }

  private complete(text: string): void {
    if (!this.finishing) throw new Error("R2T2 sent its final transcription before END");
    this.emitDelta(finalDelta(this.emittedText, text));
    this.finalCallback?.(text);
    if (this.close()) this.resolveCompletion();
  }

  private fail(error: Error, notify = true): void {
    const callback = this.errorCallback;
    if (!this.close()) return;
    this.rejectCompletion(error);
    if (notify) callback?.(error);
  }

  private close(): boolean {
    const req = this.request;
    if (!req) return false;
    this.request = undefined;
    clearTimeout(this.finishTimer);
    this.finishTimer = undefined;
    this.pendingSse = "";
    this.emittedText = "";
    this.deltaCallback = undefined;
    this.finalCallback = undefined;
    this.errorCallback = undefined;
    this.response?.destroy();
    this.response = undefined;
    req.destroy();
    this.releaseSlot?.();
    this.releaseSlot = undefined;
    return true;
  }
}

export class R2T2Adapter implements AsrAdapter {
  private server?: ManagedProcess;
  private configDir?: string;
  private activeSession?: R2T2Session;
  private startup?: AbortController;
  private startPromise?: Promise<void>;
  private stopPromise?: Promise<void>;

  constructor(private readonly mode: "streaming" | "offline" = "streaming") {}

  private batchActive = false;
  private readonly offlineId = "batch-" + randomUUID();

  async transcribeBlock(pcm: Buffer, context: string, signal?: AbortSignal): Promise<string> {
    if (this.mode !== "offline" || this.batchActive || this.stopPromise || !this.server?.current?.pid) {
      throw new Error("Offline engine unavailable or busy");
    }
    if (!pcm.length || pcm.length > BATCH_MAX_BYTES || pcm.length % PCM_SAMPLE_BYTES) {
      throw new Error("Invalid offline PCM block");
    }
    signal?.throwIfAborted();
    this.batchActive = true;
    try {
      return await postBlock(pcm, context, this.offlineId, signal);
    } finally {
      this.batchActive = false;
    }
  }

  start(): Promise<void> {
    if (this.stopPromise) return this.stopPromise.then(() => this.start());
    if (this.startPromise) return this.startPromise;
    this.startup = new AbortController();
    this.startPromise = this.launch(this.startup.signal).catch(async (error: unknown) => {
      try {
        await this.shutdown();
      } finally {
        this.startPromise = undefined;
      }
      throw error;
    });
    return this.startPromise;
  }

  async openSession(options: AsrSessionOptions): Promise<AsrSession> {
    if (this.mode !== "streaming") throw new Error("Expected streaming engine");
    const starting = this.startPromise;
    if (!starting || this.stopPromise) throw new Error("R2T2 adapter is stopped");
    await starting;
    if (this.startPromise !== starting || this.stopPromise || !this.server?.current?.pid) {
      throw new Error("R2T2 server is unavailable");
    }
    if (this.activeSession) throw new Error("R2T2 already has an active session");

    const session = new R2T2Session(options, () => {
      this.activeSession = undefined;
    });
    this.activeSession = session;
    return session;
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.startup?.abort();
    this.stopPromise = this.stopStartedServer().finally(() => {
      this.startPromise = undefined;
      this.stopPromise = undefined;
    });
    return this.stopPromise;
  }

  private async launch(signal: AbortSignal): Promise<void> {
    this.configDir = mkdtempSync(join(tmpdir(), "r2t2-"));
    const configPath = join(this.configDir, "server.json");
    writeFileSync(configPath, JSON.stringify({
      host: ASR_HOST,
      port: ASR_PORT,
      backend: process.platform === "win32" ? "vulkan" : "metal",
      device: 0,
      threads: 4,
      lazy_load: false,
      max_loaded_models: 1,
      live_ingest: {
        idle_timeout_ms: 30_000,
        total_timeout_ms: 180_000,
        max_body_bytes: 536_870_912,
        max_chunk_bytes: 8_388_608,
        send_timeout_ms: 30_000,
      },
      models: [{
        id: this.mode === "offline" ? this.offlineId : MODEL_ID,
        family: "confucius4_r2t2",
        path: ASR_MODEL_PATH,
        task: "asr",
        mode: this.mode,
        session_options: this.mode === "offline" ? undefined : {
          "confucius4_r2t2.chunk_size_ms": ASR_CHUNK_MS,
          "confucius4_r2t2.unfixed_chunk_num": ASR_UNFIXED_CHUNK_NUM,
          "confucius4_r2t2.unfixed_token_num": ASR_UNFIXED_TOKEN_NUM,
          "confucius4_r2t2.rollback_punctuation": true,
        },
      }],
    }));
    const server = new ManagedProcess(ASR_SERVER_PATH, ["--config", configPath, "--no-ui"], {
      stdio: ["ignore", 2, 2],
    });
    this.server = server;
    server.start();
    process.once("exit", this.removeConfig);

    const deadline = performance.now() + STARTUP_TIMEOUT_MS;
    while (performance.now() < deadline) {
      signal.throwIfAborted();
      const child = server.current;
      if (child?.pid && await checkHealth(signal, Math.min(1_000, deadline - performance.now()))
        && server.current === child && child.exitCode === null && child.signalCode === null) {
        signal.throwIfAborted();
        return;
      }
      await delay(Math.min(250, Math.max(0, deadline - performance.now())), undefined, { signal });
    }
    throw new Error("R2T2 server did not report healthy before startup timeout");
  }

  private async stopStartedServer(): Promise<void> {
    try {
      await this.startPromise?.catch(() => {});
      await this.activeSession?.finish();
    } finally {
      await this.shutdown();
    }
  }

  private async shutdown(): Promise<void> {
    this.startup = undefined;
    await this.server?.stop();
    this.server = undefined;
    process.off("exit", this.removeConfig);
    this.removeConfig();
  }

  private readonly removeConfig = (): void => {
    if (this.configDir) {
      rmSync(this.configDir, { recursive: true, force: true });
      this.configDir = undefined;
    }
  };
}

function postBlock(pcm: Buffer, context: string, model: string, signal?: AbortSignal): Promise<string> {
  const boundary = "r2t2-" + randomUUID();
  const prompt = context.replace(/\s+/gu, " ").trim()
    .slice(0, MAX_PROMPT_CHARS).replace(/[\uD800-\uDBFF]$/u, "");
  const field = (key: string, value: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`;
  const prefix = Buffer.from(field("model", model) + field("language", "Chinese")
    + (prompt ? field("prompt", prompt) : "")
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="part.wav"\r\n`
    + "Content-Type: audio/wav\r\n\r\n");
  const body = Buffer.concat([prefix, wavHeader(pcm.length + TAIL_SILENCE.length), pcm,
    TAIL_SILENCE, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const timeout = AbortSignal.timeout(ASR_FINISH_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const req = http.request({
      hostname: ASR_HOST, port: ASR_PORT, agent: ENGINE_KEEPALIVE_AGENT, method: "POST", path: "/v1/audio/transcriptions",
      signal: requestSignal,
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length },
    }, (res) => {
      let json = "";
      let ended = false;
      res.setEncoding("utf8");
      res.on("error", (error) => done(() => reject(error)));
      res.on("data", (chunk: string) => {
        json += chunk;
        if (json.length > MAX_SSE_CHARS) res.destroy(new Error("Offline response too large"));
      });
      res.once("end", () => {
        ended = true;
        done(() => {
          try {
            if (res.statusCode !== 200) throw new Error(`Offline ASR HTTP ${res.statusCode}`);
            const data: unknown = JSON.parse(json);
            if (!isObject(data) || typeof data.text !== "string") throw new Error("Invalid offline response");
            resolve(data.text.trim());
          } catch (error) { reject(error); }
        });
      });
      res.once("close", () => {
        if (!ended) done(() => reject(new Error("Offline ASR response closed prematurely")));
      });
    });
    req.once("error", (error) => done(() => reject(error)));
    req.end(body);
  });
}
