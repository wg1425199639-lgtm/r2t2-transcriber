import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, FolderOpen, History } from "lucide-react";
import { useEffect, useState } from "react";
import { sessionStore, useSessionStore } from "../store/session";
import { Button } from "./ui/button";

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

function duration(seconds: number): string {
  return [Math.floor(seconds / 60), String(Math.floor(seconds % 60)).padStart(2, "0")].join(":");
}

export function RecoveryPanel() {
  const { recovery, recoveryFiles, warmedUp, lastError, sessionState, connectionStatus, hotwords, background } = useSessionStore();
  const [expanded, setExpanded] = useState(false);
  const [selection, setSelection] = useState("");
  const [showPath, setShowPath] = useState(false);
  const [opening, setOpening] = useState(false);
  const [folderError, setFolderError] = useState("");

  async function openRecordings() {
    setOpening(true);
    setFolderError("");
    try {
      await invoke("open_recordings_folder");
    } catch (error) {
      setFolderError(typeof error === "string" ? error : "无法打开录音文件夹，请在桌面应用中重试。");
    } finally {
      setOpening(false);
    }
  }

  const busy = recovery?.phase === "running";
  const available = connectionStatus === "connected" && (sessionState === "idle" || sessionState === "error");
  const selected = busy ? recovery.id : selection || recoveryFiles?.[0]?.id;
  const exists = recoveryFiles?.some(file => file.id === selected);
  const path = recovery?.path;

  useEffect(() => {
    if (expanded && available && !busy) sessionStore.listRecordings();
  }, [expanded, available, busy]);

  useEffect(() => {
    if (sessionState === "starting") {
      setExpanded(false);
      setSelection("");
    }
    if (busy) setShowPath(false);
  }, [sessionState, busy]);

  return (
    <section className="shrink-0 border-t border-divider px-3 py-2 text-xs">
      <Button variant="ghost" size="sm" className="w-full justify-start px-0 text-[13px]"
        title="在访达中查看原始录音。录音或补转期间请勿移动正在使用的文件。"
        disabled={opening} onClick={openRecordings}>
        <FolderOpen aria-hidden="true" />打开录音文件夹
      </Button>
      {folderError && <p role="alert" className="select-text whitespace-pre-wrap break-all py-1 text-[var(--danger)]">{folderError}</p>}
      <button className="flex w-full items-center gap-2 py-1.5 text-[13px] font-medium disabled:opacity-50"
        aria-expanded={expanded} disabled={!available && !expanded} onClick={() => setExpanded(!expanded)}>
        <History size={15} />会后补转
        <span className="ml-auto text-primary">{busy ? recovery.percent + "%" : path ? "已完成" : ""}</span>
        <ChevronDown size={14} className={expanded ? "rotate-180" : ""} />
      </button>
      {expanded && <div className="grid min-w-0 gap-2 py-1">
        {busy ? <>
          <p role="status">{recovery.message} · {recovery.percent}%</p>
          <progress className="w-full accent-[var(--accent)]" max="100" value={recovery.percent} />
          <Button size="sm" variant="outline" disabled={!available} onClick={sessionStore.cancelRecovery}>取消补转</Button>
        </> : <>
          {recoveryFiles?.length ? <>
            <label className="grid min-w-0 gap-1 text-muted-foreground">
              选择录音 · 最近 50 条
              <select aria-label="选择录音" className="w-full rounded-md border border-divider bg-elevated px-1 py-2 text-foreground"
                value={selected ?? ""} onChange={event => setSelection(event.target.value)}>
                {!exists && <option value="">请重新选择录音</option>}
                {recoveryFiles.map(file => (
                  <option key={file.id} value={file.id}>
                    {file.pending ? "待恢复 " : ""}{dateFormat.format(file.saved)} · {duration(file.seconds)}
                  </option>
                ))}
              </select>
            </label>
            <p className="leading-5 text-muted-foreground">{hotwords.length || background.trim()
              ? "使用当前热词和背景，另存一份新稿。" : "建议先填发言人姓名，减少同音字错误。"}</p>
            <Button size="sm" disabled={!exists || !available || !warmedUp}
              className="bg-primary text-white disabled:opacity-50"
              onClick={() => selected && sessionStore.recover(selected)}>{warmedUp ? "开始补转" : "等待引擎就绪"}</Button>
          </> : <p className="text-muted-foreground">{recoveryFiles ? "还没有可用录音" : lastError?.code === "INVALID_MESSAGE"
              ? "当前连接的服务不支持补转。请先退出其他版本，再重新打开本应用。" : "正在读取录音…"}</p>}
          {recovery && <p role="status" className="leading-5 text-muted-foreground">{recovery.message}</p>}
          {path && <Button size="sm" variant="outline"
            onClick={() => void invoke("reveal_in_finder", { path }).catch(() => setShowPath(true))}>
            <FolderOpen />定位上次补转稿
          </Button>}
          {path && showPath && <p className="max-h-14 select-text overflow-auto break-all">{path}</p>}
        </>}
      </div>}
    </section>
  );
}
