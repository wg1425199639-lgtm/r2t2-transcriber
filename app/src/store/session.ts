import { useSyncExternalStore } from "react";
import { SchedulerWsClient } from "../lib/ws-client";
import type { ClientMessage, ConnectionStatus, ServerMessage } from "../lib/ws-client";

type Message<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;
type StartSession = Extract<ClientMessage, { type: "session.start" }>;
type Diagnostic = Pick<Message<"error">, "code" | "msg">;

type Edit = Message<"proof.result">["edits"][number] & { undone?: boolean };

export function displayedText(segment: TranscriptSegment): string {
  if (!segment.edits?.length) return segment.text;
  const chars = segment.text.split("");
  for (const edit of segment.edits) if (!edit.undone) chars[edit.offset] = edit.to;
  return chars.join("");
}

export interface TranscriptSegment {
  edits?: Edit[];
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
  connectionStatus: ConnectionStatus;
  warmedUp?: boolean;
  recoveryFiles?: Message<"recovery.files">["files"];
  recovery?: Message<"recovery.status">;
  engine: Message<"hello.ok">["engine"] | null;
  sessionState: Message<"state">["state"];
  vadState: Message<"state">["vad"];
  devices: Message<"devices">["devices"];
  level: Omit<Message<"level">, "type"> & { lastNonSilentTsMs: number | null };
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
  private lastTextAt = 0;
  private proofTimer?: ReturnType<typeof setTimeout>;
  private proofId = 0;
  private readonly checks = new Map<number, { segmentId: number; startedAtMs: number; base: number; text: string }>();
  private readonly overlay = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("view") === "overlay";
  private readonly listeners = new Set<() => void>();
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

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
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

  setHotwords = (hotwords: string[], background: string): boolean =>
    this.client.send({ type: "hotwords.set", hotwords, background });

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

  undoEdit = (segment: TranscriptSegment, offset: number): void => {
    const segments = this.snapshot.segments.map(item => item === segment ? {
      ...item, edits: item.edits?.map(edit => edit.offset === offset ? { ...edit, undone: true } : edit),
    } : item);
    this.update({ segments });
  };

  private cancelChecks(): void {
    clearTimeout(this.proofTimer);
    this.proofTimer = undefined;
    this.checks.clear();
  }

  private scheduleCheck(segmentId: number, final: boolean): void {
    if (!this.snapshot.proofEnabled || this.snapshot.proofStatus !== "ready" ||
        this.snapshot.sessionState === "idle" || this.overlay) return;
    // Throttle instead of debouncing so uninterrupted speech still gets checked.
    if (!final && this.proofTimer !== undefined) return;
    const run = () => {
      this.proofTimer = undefined;
      const index = this.segmentProgress.get(segmentId)?.index;
      const segment = index === undefined ? undefined : this.snapshot.segments[index];
      if (!segment || segment.text.length < 5 || this.client.connectionStatus !== "connected") return;
      const text = segment.text.slice(-80);
      const requestId = ++this.proofId;
      this.checks.delete(requestId - 4);
      this.checks.set(requestId, { segmentId, startedAtMs: segment.startedAtMs, base: segment.text.length - text.length, text });
      this.client.send({ type: "proof.check", text, final, requestId });
    };
    if (final) {
      clearTimeout(this.proofTimer);
      run();
    } else this.proofTimer = setTimeout(run, 800);
  }

  private applyChecks(message: Message<"proof.result">): void {
    const check = this.checks.get(message.requestId);
    this.checks.delete(message.requestId);
    if (!check || !message.edits.length || !this.snapshot.proofEnabled) return;
    const index = this.segmentProgress.get(check.segmentId)?.index;
    if (index === undefined) return;
    const segments = this.snapshot.segments.slice();
    const segment = segments[index];
    if (!segment || segment.startedAtMs !== check.startedAtMs || !segment.text.startsWith(check.text, check.base)) return;
    const edits = segment.edits?.slice() ?? [];
    for (const edit of message.edits) {
      const offset = check.base + edit.offset;
      if (check.text[edit.offset] !== edit.from || edits.some(previous => previous.offset === offset)) continue;
      if (this.snapshot.hotwords.some(word => {
        const at = segment.text.indexOf(word, Math.max(0, offset - word.length + 1));
        return at >= 0 && at <= offset;
      })) continue;
      edits.push({ ...edit, offset });
    }
    segments[index] = { ...segment, edits: edits.sort((a, b) => a.offset - b.offset) };
    this.update({ segments });
  }

  clearTranscript = (): void => {
    this.cancelChecks();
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
      case "proof.result":
        this.applyChecks(message);
        break;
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
        this.update({ level: { rmsDb, peakDb, tsMs, lastNonSilentTsMs } });
        break;
      }
      case "hotwords": {
        const { hotwords, background, appliesFromSegment } = message;
        this.update({ hotwords, background, appliesFromSegment });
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
      this.update({
        ...patch,
        warnings: [], lastError: null,
        sessionState,
        segments: history,
        recordingStart: history.length,
        includePrevious: false,
        level: { ...this.snapshot.level, lastNonSilentTsMs: null },
      });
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
        this.scheduleCheck(segmentId, true);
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
      ? { ...segment, text: segment.text + message.text }
      : segment;
    if (message.type === "transcript.delta") progress.lastSeq = message.seq;
    progress.index = index ?? segments.length;
    this.segmentProgress.set(segmentId, progress);
    if (message.type === "transcript.delta") this.scheduleCheck(segmentId, false);
    this.update({ segments: index === undefined ? [...segments, next] : segments.map((segment, position) => position === index ? next : segment) });
  }
}

export const sessionStore = new SessionStore(undefined,
  typeof window !== "undefined" && new URLSearchParams(window.location.search).get("view") !== "overlay"
    ? "r2t2.clearedThrough" : undefined);

export function useSessionStore(store: SessionStore = sessionStore): SessionSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
