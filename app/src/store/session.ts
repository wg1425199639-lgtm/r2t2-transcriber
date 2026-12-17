import { useSyncExternalStore } from "react";
import { SchedulerWsClient } from "../lib/ws-client";
import type { ClientMessage, ConnectionStatus, ServerMessage } from "../lib/ws-client";

type Message<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;
type StartSession = Extract<ClientMessage, { type: "session.start" }>;
type Diagnostic = Pick<Message<"error">, "code" | "msg">;

type Edit = Message<"proof.result">["edits"][number] & { undone?: boolean; pending?: boolean };

export function displayedText(segment: TranscriptSegment): string {
  const active = segment.edits?.filter(e => !e.undone && !e.pending);
  if (!active?.length) return segment.text;
  let out = "";
  let cursor = 0;
  for (const edit of active) {
    if (edit.offset < cursor || !segment.text.startsWith(edit.from, edit.offset)) continue;
    out += segment.text.slice(cursor, edit.offset) + edit.to;
    cursor = edit.offset + edit.from.length;
  }
  return out + segment.text.slice(cursor);
}

export interface TranscriptSegment {
  edits?: Edit[];
  recordingId?: string;
  offsetSec?: number;
  repair?: Message<"transcript.delta">["repair"];
  segmentId: number;
  startedAtMs: number;
  text: string;
  active: boolean;
  bookmarked?: boolean;
  reason?: Message<"segment.end">["reason"];
  durMs?: number;
}

export interface SessionSnapshot {
  proofStatus?: Message<"proof.status">["status"];
  proofEnabled?: boolean;
  proofLlm?: Omit<Message<"proof.llm.config">, "type">;
  proofLlmTest?: Omit<Message<"proof.llm.test.result">, "type">;
  proofLlmTesting?: boolean;
  knowledge?: Omit<Message<"knowledge.status">, "type">;
  captionStyle: Omit<Message<"caption.style">, "type">;
  connectionStatus: ConnectionStatus;
  warmedUp?: boolean;
  recoveryFiles?: Message<"recovery.files">["files"];
  recovery?: Message<"recovery.status">;
  engine: Message<"hello.ok">["engine"] | null;
  sessionState: Message<"state">["state"];
  vadState: Message<"state">["vad"];
  devices: Message<"devices">["devices"];
  level: Omit<Message<"level">, "type"> & { lastNonSilentTsMs: number | null };
  meeting?: Message<"meeting.status">;
  hotwords: string[];
  background: string;
  appliesFromSegment: number | null;
  segments: TranscriptSegment[];
  recordingStart: number;
  includePrevious: boolean;
  warnings: Diagnostic[];
  lastError: Diagnostic | null;
}

interface SegmentProgress {
  index?: number;
  lastSeq: number;
  ended: boolean;
}

const NON_SILENT_RMS_DB = -60;
const MAX_WARNINGS = 100;

export class SessionStore {
  private snapshot: SessionSnapshot = {
    captionStyle: { fontSize: 28, maxLines: 2, maxChars: 28, fontPreset: "heiti" },
    connectionStatus: "disconnected",
    engine: null,
    sessionState: "idle",
    vadState: "idle",
    devices: [],
    level: { rmsDb: -60, peakDb: -60, tsMs: 0, lastNonSilentTsMs: null },
    hotwords: [],
    background: "",
    appliesFromSegment: null,
    segments: [],
    recordingStart: 0,
    includePrevious: false,
    warnings: [],
    lastError: null,
  };
  private controls: Omit<SessionSnapshot, "segments" | "level"> = this.snapshot;
  private lastTextAt = 0;
  private proofTimer?: ReturnType<typeof setTimeout>;
  private proofId = 0;
  private retryLlmAt = 0;
  private readonly checks = new Map<number, { segmentId: number; startedAtMs: number; base: number; text: string }>();
  private readonly lastProofChecked = new Map<number, string>();
  private readonly llmChecks = new Map<number, {
    current: { segmentId: number; startedAtMs: number; text: string };
  }>();
  private readonly overlay = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("view") === "overlay";
  private readonly listeners = new Set<() => void>();
  private readonly levelListeners = new Set<() => void>();
  private readonly segmentProgress = new Map<number, SegmentProgress>();
  private readonly unsubscribeClient: Array<() => void>;

  constructor(private readonly client = new SchedulerWsClient(), private readonly clearKey?: string) {
    this.snapshot.connectionStatus = client.connectionStatus;
    this.snapshot.proofEnabled = !this.overlay;
    try { if (localStorage.getItem("r2t2.proof") === "off") this.snapshot.proofEnabled = false; } catch { /* Optional preference. */ }
    this.unsubscribeClient = [
      client.onStatusChange((connectionStatus) => this.update({
        connectionStatus,
        ...(connectionStatus === "connected" && this.snapshot.lastError?.code === "WS_ERROR" ? { lastError: null } : {}),
      })),
      client.onMessage((message) => this.receive(message)),
      client.onError((error) => this.update({ lastError: { code: "WS_ERROR", msg: error.message } })),
    ];
  }

  getSnapshot = (): SessionSnapshot => this.snapshot;

  getControls = () => this.controls;

  getLevel = (): SessionSnapshot["level"] => this.snapshot.level;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  subscribeLevel = (listener: () => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => { this.levelListeners.delete(listener); };
  };

  connect = (): void => this.client.connect();
  close = (): void => {
    this.cancelChecks();
    this.client.close();
  };

  dispose(): void {
    this.close();
    for (const unsubscribe of this.unsubscribeClient) unsubscribe();
    this.listeners.clear();
    this.levelListeners.clear();
  }

  startSession = (source: StartSession["source"], deviceId?: string, frameMs?: StartSession["frameMs"], channel?: number, fallback?: boolean): boolean =>
    this.client.send({ type: "session.start", source, deviceId, frameMs, channel, fallback });

  listRecordings = (): boolean => {
    this.update({ recoveryFiles: undefined });
    return this.client.send({ type: "recovery.list" });
  };
  recover = (id: string): boolean => this.client.send({ type: "recovery.start", id });
  cancelRecovery = (): boolean => this.client.send({ type: "recovery.cancel" });

  stopSession = (): boolean => this.client.send({ type: "session.stop" });

  setMode = (mode: Message<"meeting.status">["mode"]): boolean =>
    this.client.send({ type: "meeting.set", mode });

  setHotwords = (hotwords: string[], background: string): boolean =>
    this.client.send({ type: "hotwords.set", hotwords, background });

  setCaptionStyle = (style: Omit<Message<"caption.style">, "type">): boolean => {
    this.update({ captionStyle: style });
    return this.client.send({ type: "caption.style.set", ...style });
  };

  setProofLlmConfig = (config: { enabled: boolean; baseUrl: string; model: string; apiKey: string }): boolean =>
    this.client.send({ type: "proof.llm.set", ...config });

  testProofLlm = (config: { baseUrl: string; model: string; apiKey: string }): boolean => {
    this.update({ proofLlmTesting: true, proofLlmTest: undefined });
    const sent = this.client.send({ type: "proof.llm.test", ...config });
    if (!sent) this.update({ proofLlmTesting: false });
    return sent;
  };

  reloadKnowledge = (): boolean => this.client.send({ type: "knowledge.reload" });

  private draftQueue: TranscriptSegment[] = [];
  private draftCheck?: { requestId: number; segment: TranscriptSegment };

  importKnowledgeDraft = (filename: string, content: string): boolean => {
    if (!this.client.send({ type: "knowledge.importDraft", filename, content })) return false;
    this.draftQueue = this.snapshot.segments.slice(this.snapshot.recordingStart)
      .filter(segment => !segment.active && segment.text.length > 0 && segment.text.length <= 2000);
    this.nextDraftCheck();
    return true;
  };

  private nextDraftCheck() {
    const segment = this.draftQueue.shift();
    this.draftCheck = undefined;
    if (!segment) return;
    const requestId = ++this.proofId;
    this.draftCheck = { segment, requestId };
    if (!this.client.send({ type: "draft.check", requestId, text: segment.text })) {
      this.draftQueue = [];
      this.draftCheck = undefined;
    }
  }

  private receiveDraft(message: Message<"draft.result">) {
    if (message.requestId !== this.draftCheck?.requestId) return;
    const { segment } = this.draftCheck;
    if (message.edits.length) {
      const segments = this.snapshot.segments.map(item => {
        if (item.startedAtMs !== segment.startedAtMs || item.segmentId !== segment.segmentId
          || item.text !== segment.text) return item;
        return this.mergeSegmentEdits(item, message.edits, 0, segment.text) ?? item;
      });
      this.update({ segments });
    }
    this.nextDraftCheck();
  }

  clearKnowledgeDraft = (): boolean => {
    this.draftQueue = [];
    this.draftCheck = undefined;
    return this.client.send({ type: "knowledge.clearDraft" });
  };

  refreshDevices = (): boolean => this.client.send({ type: "devices.list" });

  toggleBookmark = (segmentId: number, startedAtMs?: number): boolean =>
    this.toggleMatchingBookmark((segment) => segment.segmentId === segmentId
      && (startedAtMs === undefined ? segment.text.trim().length > 0 : segment.startedAtMs === startedAtMs));

  toggleLatestBookmark = (): boolean =>
    this.toggleMatchingBookmark((segment) => segment.text.trim().length > 0);

  setIncludePrevious = (includePrevious: boolean): void => this.update({ includePrevious });

  exportSegments = (): TranscriptSegment[] => {
    const { segments, recordingStart, includePrevious } = this.snapshot;
    const selected = includePrevious || recordingStart === 0 ? segments : segments.slice(recordingStart);
    if (!this.snapshot.proofEnabled) return selected;
    return selected.map(segment => segment.edits?.length ? { ...segment, text: displayedText(segment) } : segment);
  };

  setProofEnabled = (enabled: boolean): void => {
    this.cancelChecks();
    try { localStorage.setItem("r2t2.proof", enabled ? "on" : "off"); } catch { /* In-memory only. */ }
    this.update({ proofEnabled: enabled });
    const last = this.snapshot.segments.at(-1);
    if (enabled && last?.active) this.scheduleCheck(last.segmentId, false);
  };

  private learn(segment: TranscriptSegment, offset: number, action: "accept" | "undo") {
    const { recordingId, offsetSec } = segment;
    const edit = segment.edits?.find(e => e.offset === offset && !e.undone);
    if (!recordingId || offsetSec === undefined || !edit || Boolean(edit.pending) !== (action === "accept")
      || !this.snapshot.segments.includes(segment)) return;
    const { from, to } = edit;
    this.client.send({ type: "learning.edit", action, recordingId, offsetSec, segmentId: segment.segmentId,
      context: segment.text.slice(Math.max(0, offset - 40), offset + from.length + 40), edit: { offset, from, to } });
  }

  acceptEdit = (segment: TranscriptSegment, offset: number): void => {
    this.learn(segment, offset, "accept");
    const segments = this.snapshot.segments.map(item => item === segment ? {
      ...item, edits: item.edits?.map(edit => edit.offset === offset && !edit.undone
        ? { ...edit, pending: false } : edit),
    } : item);
    this.update({ segments });
  };

  undoEdit = (segment: TranscriptSegment, offset: number): void => {
    this.learn(segment, offset, "undo");
    const segments = this.snapshot.segments.map(item => item === segment ? {
      ...item, edits: item.edits?.map(edit => edit.offset === offset ? { ...edit, undone: true } : edit),
    } : item);
    this.update({ segments });
  };

  private cancelChecks(): void {
    clearTimeout(this.proofTimer);
    this.proofTimer = undefined;
    this.checks.clear();
    this.lastProofChecked.clear();
    this.llmChecks.clear();
  }

  private scheduleCheck(segmentId: number, final: boolean): void {
    if (!this.snapshot.proofEnabled || this.snapshot.proofStatus !== "ready" ||
        this.snapshot.sessionState === "idle" || this.overlay) return;
    // Skip redundant MacBERT CPU work during live speech while Small LLM is active and healthy.
    if (!final && this.snapshot.proofLlm?.enabled && this.snapshot.proofLlm.status !== "error") return;
    // Throttle instead of debouncing so uninterrupted speech still gets checked.
    if (!final && this.proofTimer !== undefined) return;
    const run = () => {
      this.proofTimer = undefined;
      const index = this.segmentProgress.get(segmentId)?.index;
      const segment = index === undefined ? undefined : this.snapshot.segments[index];
      if (!segment || segment.text.length < 5 || this.client.connectionStatus !== "connected") return;
      const text = segment.text.slice(-80);
      if (!final && this.lastProofChecked.get(segmentId) === text) return;
      this.lastProofChecked.set(segmentId, text);
      if (final) this.lastProofChecked.delete(segmentId);
      const requestId = ++this.proofId;
      if (this.checks.size >= 4) this.checks.delete(this.checks.keys().next().value!);
      this.checks.set(requestId, { segmentId, startedAtMs: segment.startedAtMs, base: segment.text.length - text.length, text });
      this.client.send({ type: "proof.check", text, final, requestId });
    };
    if (final) {
      clearTimeout(this.proofTimer);
      run();
    } else this.proofTimer = setTimeout(run, 800);
  }

  private scheduleLlmCheck(segmentId: number): boolean {
    if (!this.snapshot.proofEnabled || !this.snapshot.proofLlm?.enabled ||
        this.snapshot.sessionState === "idle" || this.overlay ||
        this.client.connectionStatus !== "connected") return false;
    const index = this.segmentProgress.get(segmentId)?.index;
    if (index === undefined) return false;
    const segment = this.snapshot.segments[index];
    if (!segment || segment.text.trim().length < 2 || segment.text.length > 400) return false;

    if (this.snapshot.proofLlm.status === "error") {
      if (Date.now() < this.retryLlmAt) return false;
      this.retryLlmAt = Date.now() + 30000;
    }
    const prior: TranscriptSegment[] = [];
    for (let i = index - 1; i >= this.snapshot.recordingStart && prior.length < 3; i--) {
      const candidate = this.snapshot.segments[i];
      if (candidate && !candidate.active && candidate.text.trim().length > 0) prior.push(candidate);
    }
    const previous = prior[0] && prior[0].text.length <= 400 ? prior[0] : undefined;
    const context = prior
      .slice(previous ? 1 : 0, previous ? 3 : 2)
      .reverse()
      .map(item => item.text.slice(-96));

    const requestId = ++this.proofId;
    if (this.llmChecks.size >= 8) this.llmChecks.delete(this.llmChecks.keys().next().value!);
    this.llmChecks.set(requestId, {
      current: { segmentId: segment.segmentId, startedAtMs: segment.startedAtMs, text: segment.text },
    });
    return this.client.send({
      type: "proof.llm.check",
      requestId,
      context,
      ...(previous ? { previous: previous.text.slice(-96) } : {}),
      current: segment.text,
    });
  }

  private mergeSegmentEdits(
    segment: TranscriptSegment,
    incoming: readonly Message<"proof.result">["edits"][number][],
    base: number,
    expectedText: string,
  ): TranscriptSegment | null {
    if (!incoming.length || !segment.text.startsWith(expectedText, base)) return null;
    const edits = segment.edits?.slice() ?? [];
    let changed = false;
    for (const edit of incoming) {
      const offset = base + edit.offset;
      const end = offset + edit.from.length;
      if (!expectedText.startsWith(edit.from, edit.offset) || !segment.text.startsWith(edit.from, offset)) continue;
      if (this.snapshot.hotwords.some(word => {
        if (!word) return false;
        let fromIndex = Math.max(0, offset - word.length + 1);
        while (fromIndex < end) {
          const at = segment.text.indexOf(word, fromIndex);
          if (at < 0 || at >= end) break;
          if (at + word.length > offset) return true;
          fromIndex = at + 1;
        }
        return false;
      })) continue;
      if (edits.some(prev => prev.offset < end && prev.offset + prev.from.length > offset)) continue;
      edits.push({ ...edit, offset, pending: true });
      changed = true;
    }
    if (!changed) return null;
    return { ...segment, edits: edits.sort((a, b) => a.offset - b.offset) };
  }

  private applyChecks(message: Message<"proof.result">): void {
    const check = this.checks.get(message.requestId);
    this.checks.delete(message.requestId);
    if (!check || !message.edits.length || !this.snapshot.proofEnabled) return;
    const index = this.segmentProgress.get(check.segmentId)?.index;
    if (index === undefined) return;
    const segments = this.snapshot.segments.slice();
    const segment = segments[index];
    if (!segment || segment.startedAtMs !== check.startedAtMs) return;
    const updated = this.mergeSegmentEdits(segment, message.edits, check.base, check.text);
    if (!updated) return;
    segments[index] = updated;
    this.update({ segments });
  }

  private applyLlmChecks(message: Message<"proof.llm.result">): void {
    const check = this.llmChecks.get(message.requestId);
    this.llmChecks.delete(message.requestId);
    if (!check || !this.snapshot.proofEnabled) return;
    if (!message.ok) {
      this.scheduleCheck(check.current.segmentId, true);
      return;
    }
    if (!message.currentEdits.length) return;
    const { segmentId, startedAtMs, text } = check.current;
    const index = this.segmentProgress.get(segmentId)?.index;
    if (index === undefined) return;
    const item = this.snapshot.segments[index];
    if (!item || item.startedAtMs !== startedAtMs || item.text !== text) return;
    const updated = this.mergeSegmentEdits(item, message.currentEdits, 0, text);
    if (!updated) return;
    const segments = this.snapshot.segments.slice();
    segments[index] = updated;
    this.update({ segments });
  }

  clearTranscript = (): void => {
    this.cancelChecks();
    this.draftQueue = [];
    this.draftCheck = undefined;
    // Remember only a timestamp, never a copy of the transcript.
    if (this.clearKey && this.lastTextAt) {
      try { localStorage.setItem(this.clearKey, String(this.lastTextAt)); } catch { /* In-memory clear still works. */ }
    }
    for (const progress of this.segmentProgress.values()) progress.index = undefined;
    this.update({ segments: [], recordingStart: 0, includePrevious: false });
  };

  private toggleMatchingBookmark(matches: (segment: TranscriptSegment) => boolean): boolean {
    const { segments } = this.snapshot;
    let index = segments.length - 1;
    while (index >= 0 && !matches(segments[index])) index--;
    if (index < 0) return false;

    const segment = { ...segments[index] };
    const bookmarked = !segment.bookmarked;
    if (bookmarked) segment.bookmarked = true;
    else delete segment.bookmarked;

    const next = segments.slice();
    next[index] = segment;
    this.update({ segments: next });
    return bookmarked;
  }

  private update(patch: Partial<SessionSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    if (Object.keys(patch).some(key => key !== "segments" && key !== "level")) {
      const { segments: _segments, level: _level, ...controls } = this.snapshot;
      this.controls = controls;
    }
    for (const listener of this.listeners) listener();
  }

  private receive(message: ServerMessage): void {
    switch (message.type) {
      case "hello.ok":
        this.updateSessionState(message.state, {
          engine: message.engine,
          recovery: undefined,
          recoveryFiles: undefined,
          ...(this.snapshot.lastError?.code === "WS_ERROR" ? { lastError: null } : {}),
        });
        break;
      case "state":
        this.updateSessionState(message.state, { vadState: message.vad });
        break;
      case "recovery.files":
        this.update({
          recoveryFiles: message.files,
          warnings: message.files.length < 50 && !message.files.some(f => f.pending)
            ? this.snapshot.warnings.filter(w => w.code !== "RECOVER") : this.snapshot.warnings,
        });
        break;
      case "recovery.status":
        this.update({
          recovery: message,
          ...(message.phase === "running" && this.snapshot.lastError?.code === "RECOVERY_BUSY" ? { lastError: null } : {}),
        });
        break;
      case "proof.status":
        this.update({ proofStatus: message.status });
        if (message.status !== "ready") this.cancelChecks();
        else {
          const segment = this.snapshot.segments.at(-1);
          if (segment?.active) this.scheduleCheck(segment.segmentId, false);
        }
        break;
      case "meeting.status":
        this.update({ meeting: message });
        break;
      case "draft.result":
        this.receiveDraft(message);
        break;
      case "proof.result":
        this.applyChecks(message);
        break;
      case "proof.llm.config": {
        const { type: _type, ...proofLlm } = message;
        if (!proofLlm.enabled) this.llmChecks.clear();
        this.retryLlmAt = proofLlm.status === "error" ? Date.now() + 30000 : 0;
        this.update({ proofLlm });
        break;
      }
      case "proof.llm.test.result": {
        const { type: _type, ...proofLlmTest } = message;
        this.update({ proofLlmTest, proofLlmTesting: false });
        break;
      }
      case "proof.llm.result":
        this.applyLlmChecks(message);
        break;
      case "knowledge.status": {
        const { type: _type, ...knowledge } = message;
        this.update({ knowledge });
        break;
      }
      case "warmup":
        this.update({ warmedUp: message.ready });
        break;
      case "devices":
        this.update({ devices: message.devices });
        break;
      case "level": {
        const { rmsDb, peakDb, tsMs } = message;
        const lastNonSilentTsMs = rmsDb > NON_SILENT_RMS_DB
          ? tsMs
          : this.snapshot.level.lastNonSilentTsMs;
        this.snapshot.level = { rmsDb, peakDb, tsMs, lastNonSilentTsMs };
        for (const listener of this.levelListeners) listener();
        break;
      }
      case "hotwords": {
        const { hotwords, background, appliesFromSegment } = message;
        this.update({ hotwords, background, appliesFromSegment });
        break;
      }
      case "caption.style": {
        const { fontSize, maxLines, maxChars, fontPreset } = message;
        this.update({ captionStyle: { fontSize, maxLines, maxChars, fontPreset } });
        break;
      }
      case "warn":
        this.update({ warnings: [...this.snapshot.warnings.slice(1 - MAX_WARNINGS), { code: message.code, msg: message.msg }] });
        break;
      case "error":
        this.update({ lastError: { code: message.code, msg: message.msg } });
        break;
      case "segment.start":
      case "transcript.delta":
      case "segment.end":
        this.mergeSegment(message);
        break;
    }
  }

  private updateSessionState(sessionState: SessionSnapshot["sessionState"], patch: Partial<SessionSnapshot>): void {
    if (sessionState === "starting" && this.snapshot.sessionState !== "starting") {
      this.cancelChecks();
      this.segmentProgress.clear();
      const history = this.snapshot.segments
        .filter((segment) => !segment.active || segment.text.trim().length > 0)
        .map((segment) => segment.active ? { ...segment, active: false } : segment);
      const resetLevel = { ...this.snapshot.level, lastNonSilentTsMs: null };
      this.update({
        ...patch,
        warnings: [], lastError: null,
        sessionState,
        segments: history,
        recordingStart: history.length,
        includePrevious: false,
        level: resetLevel,
      });
      for (const listener of this.levelListeners) listener();
      return;
    }
    this.update({ ...patch, sessionState });
  }

  private mergeSegment(message: Message<"segment.start" | "transcript.delta" | "segment.end">): void {
    if (message.type !== "segment.end" && this.snapshot.sessionState === "idle" && this.clearKey) {
      try {
        if (message.tsMs <= Number(localStorage.getItem(this.clearKey) ?? -1)) return;
      } catch { /* Storage may be disabled. */ }
    }
    if (message.type === "transcript.delta") this.lastTextAt = message.tsMs;
    const { segmentId } = message;
    const progress = this.segmentProgress.get(segmentId) ?? { lastSeq: -1, ended: false };
    if (progress.ended) return;

    const index = progress.index;
    const segments = this.snapshot.segments;
    const current = index === undefined ? undefined : segments[index];

    if (message.type === "segment.end") {
      progress.ended = true;
      this.segmentProgress.set(segmentId, progress);
      if (index === undefined || !current) return;
      if (current.text.trim().length === 0) {
        progress.index = undefined;
        for (const entry of this.segmentProgress.values()) {
          if (entry.index !== undefined && entry.index > index) entry.index--;
        }
        this.update({ segments: segments.filter((_, position) => position !== index) });
      } else {
        if (!this.overlay && this.snapshot.proofEnabled && current.text.length <= 2000
          && (this.snapshot.knowledge?.draftFilename || /先生|女士/.test(current.text))) {
          this.draftQueue.push(current);
          if (!this.draftCheck) this.nextDraftCheck();
        }
        this.lastProofChecked.delete(segmentId);
        const usedLlm = this.scheduleLlmCheck(segmentId);
        if (usedLlm) {
          clearTimeout(this.proofTimer);
          this.proofTimer = undefined;
        } else {
          this.scheduleCheck(segmentId, true);
        }
        const { reason, durMs } = message;
        this.update({ segments: segments.map((segment, position) =>
          position === index ? { ...current, active: false, reason, durMs } : segment) });
      }
      return;
    }

    if (message.type === "segment.start" && this.segmentProgress.has(segmentId)) return;
    if (message.type === "transcript.delta" && message.seq <= progress.lastSeq) return;

    const segment = current ?? { segmentId, startedAtMs: message.tsMs, text: "", active: true };
    const next = message.type === "transcript.delta"
      ? message.repair
        ? { ...segment, text: message.text, edits: [], repair: message.repair }
        : { ...segment, text: segment.text + message.text }
      : { ...segment, recordingId: message.recordingId, offsetSec: message.offsetSec };
    if (message.type === "transcript.delta") progress.lastSeq = message.seq;
    progress.index = index ?? segments.length;
    this.segmentProgress.set(segmentId, progress);
    if (message.type === "transcript.delta") this.scheduleCheck(segmentId, false);
    const updated = segments.slice();
    updated[index ?? updated.length] = next;
    this.update({ segments: updated });
  }
}

export const sessionStore = new SessionStore(undefined,
  typeof window !== "undefined" && new URLSearchParams(window.location.search).get("view") !== "overlay"
    ? "r2t2.clearedThrough" : undefined);

export function useSessionStore(store: SessionStore = sessionStore): SessionSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function useSessionLevel(store: SessionStore = sessionStore): SessionSnapshot["level"] {
  return useSyncExternalStore(store.subscribeLevel, store.getLevel, store.getLevel);
}

export function useControls(store: SessionStore = sessionStore) {
  return useSyncExternalStore(store.subscribe, store.getControls, store.getControls);
}
