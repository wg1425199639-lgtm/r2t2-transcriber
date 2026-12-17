/// <reference path="../../../scheduler/node_modules/@types/node/index.d.ts" />

import { z } from "zod";
import type { ClientMessage, ServerMessage } from "../../../scheduler/src/protocol";

// Wire values mirrored from the scheduler protocol for browser validation.
const SHORT_FRAME_MS = 160;
const FRAME_MS = 320;

export const PROTOCOL_VERSION = 1;

const version = z.literal(PROTOCOL_VERSION);
const sessionState = z.enum(["idle", "starting", "running", "stopping", "error"]);
const vadState = z.enum(["idle", "speaking", "pausing", "rotating"]);
const nonNegativeInteger = z.number().int().nonnegative();
const timestamp = z.number().finite().nonnegative();
const hotwordsFields = {
  hotwords: z.array(z.string()),
  background: z.string(),
};
const diagnosticFields = {
  code: z.string(),
  msg: z.string(),
};
const device = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["input", "system"]),
  builtIn: z.boolean().optional(),
  channels: z.number().int().nonnegative().optional(),
}).strict();
const proofEdit = z.object({
  offset: nonNegativeInteger,
  from: z.string().min(1).max(32),
  to: z.string().min(1).max(32),
}).strict();
const proofLlmFields = {
  enabled: z.boolean(),
  baseUrl: z.string().max(300),
  model: z.string().max(200),
  apiKey: z.string().max(300),
};
const proofLlmStatus = z.enum(["disabled", "ready", "error"]);
const knowledgeFileSummary = z.object({
  name: z.string(),
  entries: nonNegativeInteger,
  updatedAt: z.string().optional(),
}).strict();
const captionStyleFields = {
  fontSize: z.number().int().min(16).max(96),
  maxLines: z.number().int().min(1).max(4),
  maxChars: z.number().int().min(12).max(80),
  fontPreset: z.enum(["heiti", "pingfang", "sarasa", "songti"]),
};

const meetingMode = z.enum(["auto", "host", "statement", "question", "answer"]);
export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("meeting.set"), mode: meetingMode }).strict(),
  z.object({
    type: z.literal("learning.edit"), action: z.enum(["accept", "undo"]),
    recordingId: z.string().uuid(), segmentId: nonNegativeInteger, offsetSec: timestamp,
    context: z.string().max(128), edit: proofEdit,
  }).strict(),
  z.object({
    type: z.literal("draft.check"), requestId: nonNegativeInteger,
    text: z.string().min(1).max(2000),
  }).strict(),
  z.object({
    type: z.literal("proof.check"), requestId: nonNegativeInteger, text: z.string().max(80), final: z.boolean(),
  }).strict(),
  z.object({ type: z.literal("proof.llm.get") }).strict(),
  z.object({ type: z.literal("proof.llm.set"), ...proofLlmFields }).strict(),
  z.object({
    type: z.literal("proof.llm.test"),
    baseUrl: z.string().max(300),
    model: z.string().max(200),
    apiKey: z.string().max(300),
  }).strict(),
  z.object({
    type: z.literal("proof.llm.check"),
    requestId: nonNegativeInteger,
    context: z.array(z.string().max(400)).max(2),
    previous: z.string().max(400).optional(),
    current: z.string().min(1).max(400),
  }).strict(),
  z.object({ type: z.literal("knowledge.get") }).strict(),
  z.object({ type: z.literal("knowledge.reload") }).strict(),
  z.object({
    type: z.literal("knowledge.importDraft"),
    filename: z.string().min(1).max(200),
    content: z.string().min(1).max(200_000),
  }).strict(),
  z.object({ type: z.literal("knowledge.clearDraft") }).strict(),
  z.object({ type: z.literal("hello"), v: version, role: z.enum(["app", "caption"]).optional() }).strict(),
  z.object({ type: z.literal("recovery.list") }).strict(),
  z.object({ type: z.literal("recovery.start"), id: z.string().uuid() }).strict(),
  z.object({ type: z.literal("recovery.cancel") }).strict(),
  z.object({ type: z.literal("devices.list") }).strict(),
  z.object({
    type: z.literal("session.start"),
    source: z.enum(["system", "mic"]),
    deviceId: z.string().optional(),
    channel: z.number().int().min(0).max(256).optional(),
    fallback: z.boolean().optional(),
    frameMs: z.union([z.literal(SHORT_FRAME_MS), z.literal(FRAME_MS)]).optional(),
  }).strict(),
  z.object({ type: z.literal("session.stop") }).strict(),
  z.object({ type: z.literal("hotwords.set"), ...hotwordsFields }).strict(),
  z.object({ type: z.literal("hotwords.get") }).strict(),
  z.object({ type: z.literal("caption.style.set"), ...captionStyleFields }).strict(),
  z.object({
    type: z.literal("export.request"),
    format: z.enum(["md", "txt"]),
    sessionId: z.string(),
  }).strict(),
]);

export const serverMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("meeting.status"), mode: meetingMode,
    phase: z.enum(["host", "statement", "question", "answer"]), verifier: z.boolean(),
  }).strict(),
  z.object({ type: z.literal("draft.result"), requestId: nonNegativeInteger, edits: z.array(proofEdit) }).strict(),
  z.object({
    type: z.literal("hello.ok"),
    v: version,
    engine: z.object({ name: z.string(), quant: z.enum(["F16", "Q8_0"]) }).strict(),
    state: sessionState,
  }).strict(),
  z.object({ type: z.literal("recovery.files"), files: z.array(z.object({
    id: z.string().uuid(), saved: timestamp, seconds: timestamp, pending: z.boolean(),
  }).strict()) }).strict(),
  z.object({
    type: z.literal("recovery.status"), phase: z.enum(["running", "done", "cancelled", "failed"]),
    id: z.string().uuid(), percent: z.number().int().min(0).max(100),
    path: z.string().optional(), message: z.string(),
  }).strict(),
  z.object({ type: z.literal("proof.status"), status: z.enum(["missing", "loading", "ready", "failed"]) }).strict(),
  z.object({
    type: z.literal("proof.result"), requestId: nonNegativeInteger,
    edits: z.array(proofEdit).max(80),
  }).strict(),
  z.object({
    type: z.literal("proof.llm.config"),
    ...proofLlmFields,
    status: proofLlmStatus,
    activeModel: z.string().optional(),
    detail: z.string().optional(),
  }).strict(),
  z.object({
    type: z.literal("proof.llm.test.result"),
    ok: z.boolean(),
    models: z.array(z.string()),
    activeModel: z.string().optional(),
    message: z.string(),
  }).strict(),
  z.object({
    type: z.literal("proof.llm.result"),
    requestId: nonNegativeInteger,
    ok: z.boolean(),
    currentEdits: z.array(proofEdit).max(40),
    previousEdits: z.array(proofEdit).max(40),
    detail: z.string().optional(),
  }).strict(),
  z.object({
    type: z.literal("knowledge.status"),
    ready: z.boolean(),
    totalEntries: nonNegativeInteger,
    draftEntries: nonNegativeInteger,
    draftFilename: z.string().optional(),
    files: z.array(knowledgeFileSummary),
    dir: z.string(),
    pinyinReady: z.boolean(),
    error: z.string().optional(),
  }).strict(),
  z.object({ type: z.literal("warmup"), ready: z.boolean() }).strict(),
  z.object({ type: z.literal("state"), state: sessionState, vad: vadState }).strict(),
  z.object({ type: z.literal("devices"), devices: z.array(device) }).strict(),
  z.object({
    type: z.literal("level"),
    rmsDb: z.number().finite(),
    peakDb: z.number().finite(),
    tsMs: timestamp,
  }).strict(),
  z.object({
    type: z.literal("segment.start"),
    recordingId: z.string().uuid().optional(), offsetSec: timestamp.optional(),
    segmentId: nonNegativeInteger,
    tsMs: timestamp,
  }).strict(),
  z.object({
    type: z.literal("transcript.delta"),
    repair: z.object({ reason: z.string(), original: z.string(), alternate: z.string() }).optional(),
    segmentId: nonNegativeInteger,
    seq: nonNegativeInteger,
    text: z.string(),
    tsMs: timestamp,
  }).strict(),
  z.object({
    type: z.literal("segment.end"),
    segmentId: nonNegativeInteger,
    reason: z.enum(["pause", "soft", "force", "watchdog", "stop"]),
    durMs: timestamp,
  }).strict(),
  z.object({
    type: z.literal("hotwords"),
    ...hotwordsFields,
    appliesFromSegment: nonNegativeInteger,
  }).strict(),
  z.object({ type: z.literal("caption.style"), ...captionStyleFields }).strict(),
  z.object({ type: z.literal("export.ready"), path: z.string() }).strict(),
  z.object({ type: z.literal("warn"), ...diagnosticFields }).strict(),
  z.object({ type: z.literal("error"), ...diagnosticFields }).strict(),
]);

export type { ClientMessage, ServerMessage };

export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "disconnected";

const SCHEDULER_URL = "ws://127.0.0.1:47800/ws";
const INITIAL_RETRY_MS = 500;
const MAX_RETRY_MS = 5_000;

function subscribe<T>(listeners: Set<(value: T) => void>, listener: (value: T) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export class SchedulerWsClient {
  private status: ConnectionStatus = "disconnected";
  private enabled = false;
  private socket?: WebSocket;
  private removeSocketListeners?: () => void;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryMs = INITIAL_RETRY_MS;
  private readonly statusListeners = new Set<(status: ConnectionStatus) => void>();
  private readonly messageListeners = new Set<(message: ServerMessage) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();

  constructor(private readonly url = SCHEDULER_URL) {}

  get connectionStatus(): ConnectionStatus {
    return this.status;
  }

  onStatusChange = (listener: (status: ConnectionStatus) => void): (() => void) =>
    subscribe(this.statusListeners, listener);

  onMessage = (listener: (message: ServerMessage) => void): (() => void) =>
    subscribe(this.messageListeners, listener);

  onError = (listener: (error: Error) => void): (() => void) =>
    subscribe(this.errorListeners, listener);

  connect(): void {
    if (this.enabled) return;
    this.enabled = true;
    this.setStatus("connecting");
    this.openSocket();
  }

  close(): void {
    this.enabled = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryMs = INITIAL_RETRY_MS;
    const socket = this.socket;
    this.detachSocket();
    socket?.close();
    this.setStatus("disconnected");
  }

  send(message: ClientMessage): boolean {
    const parsed = clientMessageSchema.safeParse(message);
    if (!parsed.success) {
      this.reportError(parsed.error);
      return false;
    }

    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      this.reportError(new Error("Scheduler WebSocket is disconnected"));
      return false;
    }

    try {
      this.socket.send(JSON.stringify(parsed.data));
      return true;
    } catch (error) {
      this.reportError(new Error("Unable to send scheduler message", { cause: error }));
      return false;
    }
  }

  private openSocket(): void {
    if (!this.enabled || this.socket) return;
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch (error) {
      this.reportError(new Error("Unable to open scheduler WebSocket", { cause: error }));
      this.scheduleRetry();
      return;
    }
    this.socket = socket;

    const onOpen = () => {
      this.retryMs = INITIAL_RETRY_MS;
      this.send({ type: "hello", v: PROTOCOL_VERSION });
      this.send({ type: "devices.list" });
      this.send({ type: "hotwords.get" });
      if (this.socket === socket) this.setStatus("connected");
    };
    const onMessage = (event: MessageEvent<unknown>) => this.receive(event.data);
    const onError = () => this.reportError(new Error("Scheduler WebSocket failed"));
    const onClose = () => {
      this.detachSocket();
      this.scheduleRetry();
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("message", onMessage);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    this.removeSocketListeners = () => {
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };
  }

  private detachSocket(): void {
    this.removeSocketListeners?.();
    this.removeSocketListeners = undefined;
    this.socket = undefined;
  }

  private scheduleRetry(): void {
    if (!this.enabled || this.retryTimer !== undefined) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.openSocket();
    }, this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
    this.setStatus("reconnecting");
  }

  private receive(data: unknown): void {
    if (typeof data !== "string") {
      this.reportError(new Error("Scheduler messages must be JSON text"));
      return;
    }

    let json: unknown;
    try {
      json = JSON.parse(data);
    } catch (error) {
      this.reportError(new Error("Invalid scheduler JSON", { cause: error }));
      return;
    }

    const parsed = serverMessageSchema.safeParse(json);
    if (!parsed.success) {
      this.reportError(parsed.error);
      return;
    }
    for (const listener of this.messageListeners) listener(parsed.data);
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
  }

  private reportError(error: Error): void {
    for (const listener of this.errorListeners) listener(error);
  }
}
