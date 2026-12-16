import { sessionStore, useSessionStore } from "../store/session";
import { Trash2 } from "lucide-react";
import { useRef } from "react";
import { Button } from "./ui/button";

export function TranscriptActions({ disabled, onClear }: { disabled: boolean; onClear: () => void }) {
  const { proofStatus, proofEnabled, proofLlm, segments } = useSessionStore();
  const hasEdits = segments.some(s => s.edits?.some(e => !e.undone));
  const llmEnabled = !!proofLlm?.enabled;
  const proofAvailable = proofStatus === "ready" || llmEnabled || hasEdits;
  const confirm = useRef<HTMLDialogElement>(null);
  return (
    <div className="flex shrink-0 items-center justify-between border-b border-divider px-5 py-1.5 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span>转写记录</span>
        {proofAvailable && (
          <label className="flex cursor-pointer items-center gap-1.5 text-foreground"
            title="检查新转写；开启小模型校对后在每句结束时结合上下文纠错。关闭可查看、复制和导出原文，原声和日志始终保留。">
            <input type="checkbox" className="accent-[var(--accent)]" checked={!!proofEnabled}
              onChange={event => sessionStore.setProofEnabled(event.target.checked)} />
            实时校对
          </label>
        )}
        {proofEnabled && llmEnabled && (
          <span className={proofLlm?.status === "error" ? "text-[var(--danger)]" : "text-primary"}
            title={proofLlm?.detail || (proofLlm?.activeModel ? `当前小模型：${proofLlm.activeModel}` : "小模型句末校对已开启")}>
            {proofLlm?.status === "error"
              ? (proofStatus === "ready" ? "小模型未连（已回落）" : "小模型连接异常")
              : (proofLlm?.activeModel ? `小模型 · ${proofLlm.activeModel}` : "小模型已启用")}
          </span>
        )}
        {!llmEnabled && proofStatus === "loading" && <span>校对加载中…</span>}
        {!llmEnabled && !hasEdits && (proofStatus === "failed" || proofStatus === "missing") && <span>校对不可用</span>}
        {proofEnabled && hasEdits && <span>点下划线字还原</span>}
      </div>
      <Button variant="ghost" size="sm" disabled={disabled} aria-haspopup="dialog"
        className="h-7 text-xs disabled:opacity-40 enabled:hover:text-[var(--danger)]"
        onClick={() => confirm.current?.showModal()}>
        <Trash2 aria-hidden="true" />清空记录
      </Button>
      <dialog ref={confirm} aria-labelledby="clear-title" aria-describedby="clear-help"
        className="m-auto w-[360px] rounded-2xl border border-divider bg-elevated p-5 text-foreground shadow-xl backdrop:bg-black/30">
        <h2 id="clear-title" className="text-base font-semibold">清空右侧全部记录？</h2>
        <p id="clear-help" className="mt-2 text-sm leading-6 text-muted-foreground">
          当前显示的文字和打点将被清空，之后导出只包含新内容。原始录音、已导出文件和热词会保留。正在进行的录音不会停止。
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="outline" onClick={() => confirm.current?.close()}>取消</Button>
          <Button disabled={disabled} className="bg-[var(--danger)] text-white enabled:hover:bg-[var(--danger)] enabled:hover:opacity-90"
            onClick={() => { confirm.current?.close(); onClear(); }}>确认清空</Button>
        </div>
      </dialog>
    </div>
  );
}
