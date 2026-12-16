import { Captions, Lock, LockOpen, PanelLeft } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { sessionStore, useSessionStore } from "../store/session";
import { LevelMeter } from "./LevelMeter";
import { SourcePicker } from "./SourcePicker";
import type { SourceSelection } from "./SourcePicker";
import { Button } from "./ui/button";

interface TopBarProps {
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  overlayOpen: boolean;
  overlayClickThrough: boolean;
  onToggleOverlay: () => void;
  onToggleOverlayClickThrough: () => void;
}

function formatElapsed(seconds: number): string {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

export function TopBar({
  sidebarCollapsed,
  onToggleSidebar,
  overlayOpen,
  overlayClickThrough,
  onToggleOverlay,
  onToggleOverlayClickThrough,
}: TopBarProps) {
  const { connectionStatus, devices, level, sessionState, warnings, lastError, warmedUp, recovery } = useSessionStore();
  const [source, setSource] = useState<SourceSelection>({ source: "system" });
  const [channel, setChannel] = useState(0);
  const [fallback, setFallback] = useState(true);
  const input = devices.find(d => d.id === source.deviceId && d.kind === "input");
  const maxChannel = Math.min(input?.channels ?? 0, 256);
  const activeChannel = channel <= maxChannel ? channel : 0;
  const canFallback = !!input && !input.builtIn && devices.some(d => d.builtIn);
  const notice = lastError ?? [...warnings].reverse().find(w => w.code === "AUDIO_ONLY" || w.code === "BACKUP_MIC") ?? warnings.at(-1);
  const [startedAtMs, setStartedAtMs] = useState<number | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const recording = sessionState === "running";
  const stopping = sessionState === "stopping";
  const captureActive = recording || stopping || sessionState === "starting";
  const recovering = recovery?.phase === "running";
  const actionDisabled = recovering || connectionStatus !== "connected" || stopping || (!captureActive && source.source === "mic" && !input);
  const stoppingAction = captureActive;
  const OverlayLock = overlayClickThrough ? Lock : LockOpen;
  const lockTitle = overlayClickThrough ? "鼠标穿透已锁定，点击解锁拖拽" : "字幕可拖拽，点击锁定鼠标穿透";

  useEffect(() => {
    if (recording || stopping) {
      const now = Date.now();
      setStartedAtMs((startedAt) => startedAt ?? now);
    } else {
      setStartedAtMs(null);
      setElapsedSeconds(0);
    }
  }, [recording, stopping]);

  useEffect(() => {
    if (!stoppingAction || startedAtMs === null) return;
    const update = () => setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [startedAtMs, stoppingAction]);

  useEffect(() => {
    if (channel > maxChannel) setChannel(0);
  }, [channel, maxChannel]);

  const toggleRecording = useCallback(() => {
    if (actionDisabled) return;
    if (captureActive) {
      sessionStore.stopSession();
    } else {
      sessionStore.startSession(source.source, source.deviceId, 160, input ? activeChannel : undefined, canFallback && fallback);
    }
  }, [actionDisabled, captureActive, source, input, activeChannel, canFallback, fallback]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.defaultPrevented) return;
      if (event.key.toLowerCase() === "r") {
        event.preventDefault();
        if (!event.repeat) toggleRecording();
      } else if (event.key === "\\") {
        event.preventDefault();
        if (!event.repeat) onToggleSidebar();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onToggleSidebar, toggleRecording]);

  return (
    <>
    <header className={`@container flex h-11 shrink-0 select-none items-center gap-2 border-b border-[var(--border)] bg-[var(--bg)] pr-3 ${sidebarCollapsed ? "pl-[84px]" : "pl-3"}`}>
      <Button
        variant="ghost"
        size="icon"
        title={"切换侧边栏 (⌘\\)"}
        aria-label="切换侧边栏"
        aria-expanded={!sidebarCollapsed}
        onClick={onToggleSidebar}
      >
        <PanelLeft size={16} strokeWidth={1.5} className="text-[var(--text-2)]" />
      </Button>
      <SourcePicker devices={devices} value={source} onChange={next => { setSource(next); setChannel(0); }} disabled={captureActive} />
      {!captureActive && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-8 shrink-0 whitespace-nowrap px-2 text-xs text-[var(--text-2)] hover:text-[var(--text)]"
          onClick={() => sessionStore.refreshDevices()}
        >
          刷新音源
        </Button>
      )}
      {input && (input.channels ?? 2) > 1 && (
        <select
          aria-label="输入声道"
          className="h-8 shrink-0 rounded-[8px] border border-[var(--border)] bg-[var(--bg-elevated)] px-2 text-xs text-[var(--text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] disabled:opacity-50"
          disabled={captureActive}
          value={activeChannel}
          onChange={e => setChannel(Number(e.target.value))}
        >
          <option value={0}>混合 1+2</option>
          {Array.from({ length: Math.min(input.channels ?? 2, 256) }, (_, i) =>
            <option key={i} value={i + 1}>声道 {i + 1}</option>)}
        </select>
      )}
      {canFallback && (
        <label className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[8px] px-1.5 text-xs text-[var(--text-2)] hover:text-[var(--text)]">
          <input
            type="checkbox"
            className="accent-[var(--accent)]"
            checked={fallback}
            disabled={captureActive}
            onChange={e => setFallback(e.target.checked)}
          />
          故障转内置麦
        </label>
      )}
      <LevelMeter
        level={level}
        connectionStatus={connectionStatus}
        sessionState={sessionState}
        startedAtMs={startedAtMs}
      />
      <div aria-hidden="true" className="h-full min-w-0 flex-1" data-tauri-drag-region />
      {!captureActive && connectionStatus === "connected" && <span className="hidden text-xs text-[var(--text-2)] @[52rem]:inline">{recovering ? `补转 ${recovery.percent}%` : warmedUp ? "引擎已预热" : "引擎未就绪"}</span>}
      <div className="flex shrink-0 items-center gap-1">
        <Button
          size="sm"
          variant={overlayOpen ? "outline" : "ghost"}
          title="悬浮字幕 (⌘L)"
          aria-label="悬浮字幕"
          aria-keyshortcuts="Meta+L"
          aria-pressed={overlayOpen}
          onClick={onToggleOverlay}
          className="gap-1 px-2 text-xs text-[var(--text-2)] [&_svg]:size-[15px]"
        >
          <Captions size={15} strokeWidth={1.5} aria-hidden="true" />
          <span className="hidden @[44rem]:inline">字幕</span>
        </Button>
        {overlayOpen && (
          <Button
            size="sm"
            variant={overlayClickThrough ? "outline" : "ghost"}
            title={lockTitle}
            aria-label="鼠标穿透"
            aria-pressed={overlayClickThrough}
            onClick={onToggleOverlayClickThrough}
            className="gap-1 px-2 text-xs text-[var(--text-2)] [&_svg]:size-[14px]"
          >
            <OverlayLock size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>{overlayClickThrough ? "穿透" : "可拖"}</span>
          </Button>
        )}
      </div>
      {sessionState === "starting" && <span role="status" className="text-xs text-[var(--warn)]">等待音频输入</span>}
      {(recording || stopping) && (
        <div aria-label="录制时长" className="flex shrink-0 items-center gap-2 whitespace-nowrap font-mono text-sm tabular-nums text-[var(--text-2)]">
          <span aria-hidden="true" className="size-2 rounded-full bg-[var(--danger)]" />
          {formatElapsed(elapsedSeconds)}
        </div>
      )}
      <Button
        size="sm"
        variant={stoppingAction ? "outline" : "default"}
        className={`min-w-16 shrink-0 whitespace-nowrap${stoppingAction ? "" : " bg-[var(--accent)] text-white enabled:hover:bg-[var(--accent)] enabled:hover:opacity-90"}`}
        title={stoppingAction ? "停止 (⌘R)" : "开始 (⌘R)"}
        aria-keyshortcuts="Meta+R"
        onClick={toggleRecording}
        disabled={actionDisabled}
      >
        {recovering ? "补转中" : stoppingAction ? "停止" : "开始"}
      </Button>
    </header>
    {notice && <div role="status" className="bg-[var(--bg-elevated)] px-4 py-1 text-sm text-[var(--warn)]">{notice.msg}</div>}
    </>
  );
}
