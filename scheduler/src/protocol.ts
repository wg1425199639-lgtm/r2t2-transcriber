import { z } from "zod";
import { FRAME_MS, SHORT_FRAME_MS } from "./config.js";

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

export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type ServerMessage = z.infer<typeof serverMessageSchema>;
