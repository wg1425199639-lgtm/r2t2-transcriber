import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatExportContent } from "../App";
import { SchedulerWsClient } from "./ws-client";
import type { ServerMessage } from "./ws-client";
import { SessionStore } from "../store/session";

class FakeWebSocket extends EventTarget {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  readonly sent: unknown[] = [];

  constructor(readonly url: string) {
    super();
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  close(): void {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }

  receive(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

let client: SchedulerWsClient;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeWebSocket);
  FakeWebSocket.instances = [];
  client = new SchedulerWsClient();
});

afterEach(() => {
  client.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function latestSocket(): FakeWebSocket {
  const socket = FakeWebSocket.instances.at(-1);
  if (!socket) throw new Error("Expected a WebSocket");
  return socket;
}

describe("SchedulerWsClient", () => {
  it("reconnects with capped exponential backoff and sends the handshake on every open", () => {
    client = new SchedulerWsClient("ws://127.0.0.1:47801/ws");
    const onStatus = vi.fn();
    client.onStatusChange(onStatus);
    client.connect();
    client.connect();

    for (const delay of [500, 1_000, 2_000, 4_000, 5_000, 5_000]) {
      const count = FakeWebSocket.instances.length;
      latestSocket().close();
      expect(client.connectionStatus).toBe("reconnecting");
      vi.advanceTimersByTime(delay - 1);
      expect(FakeWebSocket.instances).toHaveLength(count);
      vi.advanceTimersByTime(1);
      expect(FakeWebSocket.instances).toHaveLength(count + 1);
    }

    const socket = latestSocket();
    expect(socket.url).toBe("ws://127.0.0.1:47801/ws");
    const handshake = [{ type: "hello", v: 1 }, { type: "devices.list" }, { type: "hotwords.get" }];
    socket.open();
    expect(socket.sent).toEqual(handshake);
    expect(onStatus.mock.calls).toEqual([["connecting"], ["reconnecting"], ["connected"]]);

    socket.close();
    vi.advanceTimersByTime(499);
    expect(latestSocket()).toBe(socket);
    vi.advanceTimersByTime(1);
    const reconnected = latestSocket();
    expect(reconnected).not.toBe(socket);
    reconnected.open();
    expect(reconnected.sent).toEqual(handshake);

    reconnected.close();
    client.close();
    expect(client.connectionStatus).toBe("disconnected");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(latestSocket()).toBe(reconnected);
  });

  it("reports malformed JSON, invalid schemas and binary frames while accepting valid messages", () => {
    const onError = vi.fn();
    const onMessage = vi.fn();
    client.onError(onError);
    client.onMessage(onMessage);
    client.connect();
    const socket = latestSocket();
    expect(socket.url).toBe("ws://127.0.0.1:47800/ws");
    socket.open();

    socket.receive("{");
    socket.receive('{"type":"state","state":"idle"}');
    socket.receive('{"type":"devices","devices":[{"id":"1","name":"Mic","kind":"input","extra":true}]}');
    socket.receive(new ArrayBuffer(0));
    expect(onError).toHaveBeenCalledTimes(4);
    expect(onMessage).not.toHaveBeenCalled();

    const valid = { type: "state", state: "running", vad: "speaking" };
    socket.receive(JSON.stringify(valid));
    expect(onMessage).toHaveBeenCalledExactlyOnceWith(valid);

    client.close();
    socket.receive(JSON.stringify(valid));
    socket.open();
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(socket.sent).toHaveLength(3);
  });
});

describe("SessionStore", () => {
  it("toggles bookmarks on non-empty segments and keeps them through deltas and completion", () => {
    const store = new SessionStore(client);
    store.connect();
    const socket = latestSocket();
    socket.open();
    const emit = (message: ServerMessage) => socket.receive(JSON.stringify(message));
    expect(store.toggleLatestBookmark()).toBe(false);

    emit({ type: "transcript.delta", segmentId: 1, seq: 1, text: "重点", tsMs: 10 });
    emit({ type: "transcript.delta", segmentId: 2, seq: 1, text: " \t", tsMs: 20 });
    const before = store.getSnapshot();
    expect(store.toggleBookmark(2)).toBe(false);
    expect(store.getSnapshot()).toBe(before);
    expect(store.toggleLatestBookmark()).toBe(true);
    expect(store.getSnapshot().segments[1]).toBe(before.segments[1]);
    expect(before.segments[0]).not.toHaveProperty("bookmarked");

    emit({ type: "transcript.delta", segmentId: 1, seq: 2, text: "内容", tsMs: 30 });
    expect(store.getSnapshot().segments[0]).toMatchObject({ text: "重点内容", active: true, bookmarked: true });
    emit({ type: "segment.end", segmentId: 1, reason: "pause", durMs: 100 });
    expect(store.getSnapshot().segments[0]).toMatchObject({ active: false, bookmarked: true });
    expect(store.toggleBookmark(1)).toBe(false);
    expect(store.getSnapshot().segments[0]).not.toHaveProperty("bookmarked");
    store.dispose();
  });

  it("keeps earlier recordings visible while excluding them from new exports by default", () => {
    const store = new SessionStore(client);
    store.connect();
    const socket = latestSocket();
    socket.open();
    const emit = (message: ServerMessage) => socket.receive(JSON.stringify(message));
    const start = () => {
      emit({ type: "state", state: "starting", vad: "idle" });
      emit({ type: "state", state: "running", vad: "idle" });
    };
    emit({ type: "transcript.delta", segmentId: 1, seq: 1, text: "历史", tsMs: 10 });
    store.toggleLatestBookmark();
    start();
    expect(store.exportSegments()).toEqual([]);
    emit({ type: "transcript.delta", segmentId: 5, seq: 1, text: "本次", tsMs: 20 });
    expect(formatExportContent(store.exportSegments(), "txt")).toBe("本次");
    expect(formatExportContent(store.exportSegments(), "md")).not.toContain("历史");
    store.setIncludePrevious(true);
    expect(formatExportContent(store.exportSegments(), "txt")).toBe("历史\n\n本次");
    start();
    expect(store.exportSegments()).toEqual([]);
    expect(store.getSnapshot().segments).toHaveLength(2);
    store.dispose();
  });

  it("selects the requested recording when segment IDs are reused", () => {
    const store = new SessionStore(client);
    store.connect();
    const socket = latestSocket();
    socket.open();
    const emit = (message: ServerMessage) => socket.receive(JSON.stringify(message));
    emit({ type: "transcript.delta", segmentId: 1, seq: 1, text: "第一轮", tsMs: 10 });
    emit({ type: "state", state: "starting", vad: "idle" });
    emit({ type: "segment.start", segmentId: 1, tsMs: 20 });
    expect(store.toggleBookmark(1)).toBe(true);
    expect(store.getSnapshot().segments.map((segment) => segment.bookmarked)).toEqual([true, undefined]);

    emit({ type: "transcript.delta", segmentId: 1, seq: 1, text: "第二轮", tsMs: 30 });
    expect(store.toggleBookmark(1, 10)).toBe(false);
    expect(store.toggleBookmark(1, 30)).toBe(false);
    expect(store.toggleBookmark(1)).toBe(true);
    expect(store.getSnapshot().segments.map((segment) => segment.bookmarked)).toEqual([undefined, true]);
    expect(store.toggleLatestBookmark()).toBe(false);
    expect(store.toggleBookmark(1, 10)).toBe(true);
    expect(store.getSnapshot().segments.map((segment) => segment.bookmarked)).toEqual([true, undefined]);
    store.dispose();
  });

  it("appends increasing deltas per segment and drops empty completed segments", () => {
    const store = new SessionStore(client);
    store.connect();
    const socket = latestSocket();
    socket.open();
    const emit = (message: ServerMessage) => socket.receive(JSON.stringify(message));
    const delta = (segmentId: number, seq: number, text: string) =>
      emit({ type: "transcript.delta", segmentId, seq, text, tsMs: 20 });

    emit({ type: "segment.start", segmentId: 1, tsMs: 10 });
    delta(1, 2, "首段");
    const firstSnapshot = store.getSnapshot();
    delta(1, 2, "重复");
    delta(1, 1, "乱序");
    expect(store.getSnapshot()).toBe(firstSnapshot);

    emit({ type: "segment.start", segmentId: 2, tsMs: 15 });
    delta(2, 1, " \t");
    delta(3, 1, "次段");
    emit({ type: "segment.start", segmentId: 3, tsMs: 16 });
    emit({ type: "segment.end", segmentId: 2, reason: "pause", durMs: 100 });
    delta(2, 2, "迟到");
    delta(3, 2, "。");
    delta(1, 3, "。");
    emit({ type: "segment.end", segmentId: 1, reason: "soft", durMs: 200 });
    delta(1, 4, "迟到");

    expect(firstSnapshot.segments[0].text).toBe("首段");
    expect(store.getSnapshot().segments).toEqual([
      { segmentId: 1, startedAtMs: 10, text: "首段。", active: false, reason: "soft", durMs: 200 },
      { segmentId: 3, startedAtMs: 20, text: "次段。", active: true },
    ]);

    emit({ type: "segment.end", segmentId: 3, reason: "stop", durMs: 300 });
    emit({ type: "hello.ok", v: 1, engine: { name: "mock", quant: "Q8_0" }, state: "starting" });
    emit({ type: "state", state: "starting", vad: "idle" });
    delta(1, 1, "新录制");
    expect(store.getSnapshot().segments.map(({ text }) => text)).toEqual(["首段。", "次段。", "新录制"]);

    store.clearTranscript();
    delta(1, 1, "重复");
    expect(store.getSnapshot().segments).toEqual([]);
    delta(1, 2, "继续");
    expect(store.getSnapshot().segments[0].text).toBe("继续");
    store.dispose();
  });
});

describe("formatExportContent", () => {
  const first = { segmentId: 1, startedAtMs: new Date(2026, 0, 1, 3, 4, 5).getTime(), text: "第一行\n第二行", active: false };
  const second = { ...first, segmentId: 2, startedAtMs: first.startedAtMs + 1000, text: "普通段落" };
  const blank = { ...first, segmentId: 3, text: " \t\n", bookmarked: true };

  it("summarizes bookmarked paragraphs above the full Markdown transcript", () => {
    const longText = "长".repeat(101);
    const segments = [{ ...first, bookmarked: true }, { ...second, text: longText, bookmarked: true }, blank];
    expect(formatExportContent(segments, "md")).toBe(
      "# 实时语音转写记录\n\n## 重点打点速览\n\n"
      + "- [03:04:05] 第一行 第二行\n"
      + `- [03:04:06] ${"长".repeat(100)}…\n\n## 全文记录\n\n`
      + `[03:04:05] 第一行\n第二行\n\n[03:04:06] ${longText}`,
    );
  });

  it("omits the overview when no non-empty paragraph is bookmarked and preserves plain text", () => {
    expect(formatExportContent([first, second, blank], "md")).toBe(
      "# 实时语音转写记录\n\n[03:04:05] 第一行\n第二行\n\n[03:04:06] 普通段落",
    );
    expect(formatExportContent([{ ...first, bookmarked: true }, second, blank], "txt")).toBe("第一行\n第二行\n\n普通段落");
    expect(formatExportContent([blank], "md")).toBe("");
    expect(formatExportContent([blank], "txt")).toBe("");
  });
});

it("sends recovery controls and keeps the live draft separate", () => {
  const store = new SessionStore(client);
  store.connect();
  const ws = latestSocket();
  ws.open();
  const id = "00000000-0000-4000-8000-000000000001";
  const receive = (message: ServerMessage) => ws.receive(JSON.stringify(message));
  receive({ type: "segment.start", segmentId: 1, tsMs: 100 });
  receive({ type: "transcript.delta", segmentId: 1, tsMs: 100, seq: 1, text: "现场原稿" });
  store.listRecordings();
  receive({ type: "recovery.files", files: [{ id, pending: true, saved: 100, seconds: 14 }] });
  expect(store.getSnapshot().recoveryFiles?.[0]?.id).toBe(id);
  store.recover(id);
  receive({ type: "recovery.status", id, phase: "running", percent: 12, message: "正在补转" });
  expect(store.getSnapshot().recovery?.percent).toBe(12);
  store.cancelRecovery();
  expect(ws.sent.slice(-3)).toEqual([{ type: "recovery.list" }, { type: "recovery.start", id }, { type: "recovery.cancel" }]);
  expect(store.getSnapshot().segments[0]?.text).toBe("现场原稿");
  store.dispose();
});

it("keeps cleared rows out of automatic restore and accepts new text", () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) });
  const previous = { type: "transcript.delta", segmentId: 1, tsMs: 1200, seq: 1, text: "旧内容" };
  const store = new SessionStore(client, "clear-test");
  store.connect();
  latestSocket().open();
  latestSocket().receive(JSON.stringify(previous));
  store.toggleLatestBookmark();
  store.clearTranscript();
  expect(store.exportSegments()).toHaveLength(0);
  expect(storage.get("clear-test")).toBe("1200");
  store.dispose();
  const restored = new SessionStore(client, "clear-test");
  restored.connect();
  latestSocket().open();
  latestSocket().receive(JSON.stringify(previous));
  expect(restored.getSnapshot().segments).toHaveLength(0);
  latestSocket().receive(JSON.stringify({ ...previous, seq: 2, tsMs: 1300, text: "新内容" }));
  expect(restored.exportSegments().map(s => s.text)).toEqual(["新内容"]);
  restored.dispose();
});

it("checks ongoing speech, exports the selected view and remembers individual reverts", () => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  const store = new SessionStore(client);
  store.connect();
  const ws = latestSocket();
  ws.open();
  const emit = (message: ServerMessage) => ws.receive(JSON.stringify(message));
  emit({ type: "proof.status", status: "ready" });
  emit({ type: "state", state: "running", vad: "speaking" });
  const raw = "欢迎参加本次新闻发步会";
  const delta = { type: "transcript.delta", segmentId: 1, tsMs: 100, seq: 1, text: raw } as const;
  emit(delta);
  vi.advanceTimersByTime(600);
  emit({ ...delta, seq: 2, text: "，谢谢。" });
  vi.advanceTimersByTime(200);
  expect(ws.sent.at(-1)).toEqual({ type: "proof.check", requestId: 1, text: raw + "，谢谢。", final: false });
  const offset = raw.indexOf("步");
  const result = { type: "proof.result", requestId: 1, edits: [{ offset, from: "步", to: "布" }] } as const;
  emit({ ...result, edits: [...result.edits] });
  expect(store.getSnapshot().segments[0].text).toContain("发步会");
  expect(store.exportSegments()[0].text).toContain("发步会");
  store.acceptEdit(store.getSnapshot().segments[0], offset);
  expect(store.exportSegments()[0].text).toContain("发布会");
  store.setProofEnabled(false);
  expect(store.exportSegments()[0].text).toContain("发步会");
  store.setProofEnabled(true);
  store.undoEdit(store.getSnapshot().segments[0], offset);
  emit({ type: "segment.end", segmentId: 1, reason: "stop", durMs: 1000 });
  expect(ws.sent.at(-1)).toMatchObject({ type: "proof.check", final: true, requestId: 2 });
  emit({ ...result, requestId: 2, edits: [...result.edits] });
  expect(store.exportSegments()[0].text).toContain("发步会");
  store.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("drops stale proof replies after clear and protects hotwords at the new offset", () => {
  const store = new SessionStore(client);
  store.connect();
  const ws = latestSocket();
  ws.open();
  const emit = (message: ServerMessage) => ws.receive(JSON.stringify(message));
  emit({ type: "proof.status", status: "ready" });
  emit({ type: "state", state: "running", vad: "speaking" });
  const delta = { type: "transcript.delta", segmentId: 1, tsMs: 100, seq: 1, text: "新闻发步会开始了" } as const;
  emit(delta);
  vi.advanceTimersByTime(800);
  store.clearTranscript();
  emit({ ...delta, seq: 2, tsMs: 200 });
  const edits = [{ offset: 3, from: "步", to: "布" }];
  emit({ type: "proof.result", requestId: 1, edits });
  expect(store.exportSegments()[0].text).toEqual(delta.text);
  vi.advanceTimersByTime(800);
  emit({ type: "hotwords", hotwords: ["发步会"], background: "", appliesFromSegment: 2 });
  emit({ type: "proof.result", requestId: 2, edits });
  expect(store.exportSegments()[0].text).toEqual(delta.text);
  store.dispose();
});

it("clears transient WS_ERROR after reconnecting and receiving hello.ok", () => {
  const store = new SessionStore(client);
  store.connect();
  latestSocket().dispatchEvent(new Event("error"));
  latestSocket().close();
  expect(store.getSnapshot().lastError?.code).toBe("WS_ERROR");
  vi.advanceTimersByTime(500);
  latestSocket().open();
  expect(store.getSnapshot().lastError).toBeNull();
  store.dispose();
});

it("sends sentence-end LLM checks with context, protects previous segment, supports multi-char undo, and falls back on error", () => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  const store = new SessionStore(client);
  store.connect();
  const ws = latestSocket();
  ws.open();
  const emit = (message: ServerMessage) => ws.receive(JSON.stringify(message));
  emit({ type: "proof.status", status: "ready" });
  emit({
    type: "proof.llm.config",
    enabled: true,
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "qwen3-4b",
    apiKey: "",
    status: "ready",
    activeModel: "qwen3-4b",
  });
  // Idle replayed segment must not trigger LLM check.
  emit({ type: "segment.start", segmentId: 99, tsMs: 1 });
  emit({ type: "transcript.delta", segmentId: 99, seq: 1, text: "历史回放", tsMs: 2 });
  emit({ type: "segment.end", segmentId: 99, reason: "stop", durMs: 500 });
  expect(ws.sent.some((msg: any) => msg.type === "proof.llm.check")).toBe(false);

  emit({ type: "state", state: "starting", vad: "idle" });
  emit({ type: "state", state: "running", vad: "speaking" });
  emit({ type: "segment.start", segmentId: 1, tsMs: 100 });
  emit({ type: "transcript.delta", segmentId: 1, seq: 1, text: "政策以及领导的人民不出错", tsMs: 110 });
  emit({ type: "segment.end", segmentId: 1, reason: "pause", durMs: 900 });
  const req1 = ws.sent.at(-1) as any;
  expect(req1).toMatchObject({ type: "proof.llm.check", current: "政策以及领导的人民不出错", context: [] });
  emit({ type: "proof.llm.result", requestId: req1.requestId, ok: true, currentEdits: [], previousEdits: [] });

  emit({ type: "segment.start", segmentId: 2, tsMs: 200 });
  emit({ type: "transcript.delta", segmentId: 2, seq: 1, text: "已经吃了三十六局了", tsMs: 210 });
  emit({ type: "segment.end", segmentId: 2, reason: "pause", durMs: 900 });
  const req2 = ws.sent.at(-1) as any;
  expect(req2).toMatchObject({
    type: "proof.llm.check",
    previous: "政策以及领导的人民不出错",
    current: "已经吃了三十六局了",
  });
  emit({
    type: "proof.llm.result",
    requestId: req2.requestId,
    ok: true,
    previousEdits: [{ offset: 8, from: "民", to: "名" }],
    currentEdits: [{ offset: 4, from: "三十六局", to: "36G" }],
  });

  const exported = store.exportSegments();
  expect(exported[0].text).toBe("政策以及领导的人民不出错");
  expect(exported[1].text).toBe("已经吃了三十六局了");
  store.acceptEdit(store.getSnapshot().segments.at(-1)!, 4);
  expect(store.exportSegments()[1].text).toBe("已经吃了36G了");

  // Undo multi-char edit restores original text.
  const seg2 = store.getSnapshot().segments.at(-1)!;
  store.undoEdit(seg2, 4);
  expect(store.exportSegments()[1].text).toBe("已经吃了三十六局了");

  // On LLM failure, falls back to built-in MacBERT final proof.check.
  emit({ type: "segment.start", segmentId: 3, tsMs: 300 });
  emit({ type: "transcript.delta", segmentId: 3, seq: 1, text: "新闻发步会开始了", tsMs: 310 });
  emit({ type: "segment.end", segmentId: 3, reason: "pause", durMs: 900 });
  const req3 = ws.sent.at(-1) as any;
  expect(req3.type).toBe("proof.llm.check");
  emit({ type: "proof.llm.result", requestId: req3.requestId, ok: false, currentEdits: [], previousEdits: [] });
  expect(ws.sent.at(-1)).toMatchObject({ type: "proof.check", text: "新闻发步会开始了", final: true });

  store.dispose();
});

it("updates and syncs OBS caption style over WebSocket", () => {
  const store = new SessionStore(client);
  store.connect();
  const ws = latestSocket();
  ws.open();
  expect(store.getSnapshot().captionStyle).toEqual({ fontSize: 28, maxLines: 2, maxChars: 28, fontPreset: "heiti" });
  store.setCaptionStyle({ fontSize: 48, maxLines: 3, maxChars: 36, fontPreset: "sarasa" });
  expect(ws.sent.at(-1)).toEqual({ type: "caption.style.set", fontSize: 48, maxLines: 3, maxChars: 36, fontPreset: "sarasa" });
  expect(store.getSnapshot().captionStyle).toEqual({ fontSize: 48, maxLines: 3, maxChars: 36, fontPreset: "sarasa" });
  ws.receive(JSON.stringify({ type: "caption.style", fontSize: 56, maxLines: 2, maxChars: 32, fontPreset: "songti" }));
  expect(store.getSnapshot().captionStyle).toEqual({ fontSize: 56, maxLines: 2, maxChars: 32, fontPreset: "songti" });
  store.dispose();
});

it("isolates high-frequency audio level ticks from main store subscribers", () => {
  const store = new SessionStore(client);
  store.connect();
  const ws = latestSocket();
  ws.open();
  const mainListener = vi.fn();
  const levelListener = vi.fn();
  const unsubMain = store.subscribe(mainListener);
  const unsubLevel = store.subscribeLevel(levelListener);

  ws.receive(JSON.stringify({ type: "level", rmsDb: -18, peakDb: -6, tsMs: 1000 }));
  ws.receive(JSON.stringify({ type: "level", rmsDb: -14, peakDb: -4, tsMs: 1100 }));
  expect(mainListener).not.toHaveBeenCalled();
  expect(levelListener).toHaveBeenCalledTimes(2);
  expect(store.getLevel()).toEqual({ rmsDb: -14, peakDb: -4, tsMs: 1100, lastNonSilentTsMs: 1100 });
  expect(store.getSnapshot().level.rmsDb).toBe(-14);

  unsubMain();
  unsubLevel();
  store.dispose();
});

it("replaces partial echoes and logs only human acceptance and its undo", () => {
  const store = new SessionStore(client);
  store.connect();
  const socket = latestSocket();
  socket.open();
  const emit = (message: ServerMessage) => socket.receive(JSON.stringify(message));
  const recordingId = "c5eac463-2dca-48c6-8e1c-318ed984a219";
  emit({ type: "segment.start", segmentId: 1, tsMs: 15, recordingId, offsetSec: 1.5 });
  emit({ type: "transcript.delta", segmentId: 1, seq: 1, text: "错误开头", tsMs: 16 });
  emit({ type: "transcript.delta", segmentId: 1, seq: 2, text: "今年新元区将开放", tsMs: 17,
    repair: { reason: "复述", original: "错误开头和名单", alternate: "复核文字" } });
  emit({ type: "segment.end", segmentId: 1, durMs: 100, reason: "stop" });
  expect(store.exportSegments()[0]?.text).toBe("今年新元区将开放");
  store.importKnowledgeDraft("brief.txt", "今年新园区将开放");
  const request = socket.sent.at(-1) as { type: string; requestId: number };
  expect(request.type).toBe("draft.check");
  emit({ type: "draft.result", requestId: request.requestId, edits: [{ offset: 3, from: "元", to: "园" }] });
  const learned = () => socket.sent.filter(m => (m as { type: string }).type === "learning.edit");
  expect(learned()).toHaveLength(0);
  expect(store.exportSegments()[0]?.text).toBe("今年新元区将开放");
  store.acceptEdit(store.getSnapshot().segments[0]!, 3);
  expect(store.exportSegments()[0]?.text).toBe("今年新园区将开放");
  store.undoEdit(store.getSnapshot().segments[0]!, 3);
  expect(store.exportSegments()[0]?.text).toBe("今年新元区将开放");
  expect(learned()).toMatchObject([{ action: "accept", recordingId, offsetSec: 1.5 }, { action: "undo" }]);
  store.dispose();
});
