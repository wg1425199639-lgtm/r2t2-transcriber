import { invoke } from "@tauri-apps/api/core";
import { BookOpen, ChevronDown, RefreshCw, Sparkles, Upload, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { sessionStore, useControls } from "../store/session";
import { Button } from "./ui/button";

const PRESETS = [
  { label: "LM Studio", url: "http://127.0.0.1:1234/v1" },
  { label: "Ollama", url: "http://127.0.0.1:11434/v1" },
] as const;

export function ProofLlmPanel() {
  const { proofLlm, proofLlmTest, proofLlmTesting, knowledge, connectionStatus } = useControls();
  const [expanded, setExpanded] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [baseUrl, setBaseUrl] = useState("http://127.0.0.1:1234/v1");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [dirty, setDirty] = useState(false);
  const [savedNotice, setSavedNotice] = useState("");
  const [kbNotice, setKbNotice] = useState("");
  const draftInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!proofLlm || dirty) return;
    setEnabled(proofLlm.enabled);
    setBaseUrl(proofLlm.baseUrl);
    setModel(proofLlm.model);
    setApiKey(proofLlm.apiKey);
  }, [proofLlm, dirty]);

  const connected = connectionStatus === "connected";
  const badge = proofLlm?.enabled
    ? (proofLlm.status === "error" ? "未连接" : "已启用")
    : "";

  const handleSave = () => {
    const ok = sessionStore.setProofLlmConfig({ enabled, baseUrl, model, apiKey });
    if (ok) {
      setDirty(false);
      setSavedNotice(enabled ? "已保存，句末将使用小模型校对。" : "已保存，已关闭小模型校对。");
    }
  };

  const handleTest = () => {
    setSavedNotice("");
    sessionStore.testProofLlm({ baseUrl, model, apiKey });
  };

  const handleReloadKb = () => {
    setKbNotice("");
    if (sessionStore.reloadKnowledge()) {
      setKbNotice("已触发知识库热重载。");
    }
  };

  const handleDraftFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!files.length) return;
    try {
      const parts = [];
      for (const file of files) {
        if (file.size > 8 * 1024 * 1024) throw new Error("size");
        const ext = file.name.split(".").pop()?.toLowerCase();
        parts.push(ext === "doc" || ext === "docx"
          ? await invoke<string>("read_word", { format: ext, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) })
          : await file.text());
        if (!parts.at(-1)?.trim()) throw new Error("empty");
      }
      const trimmed = parts.join("\n").trim();
      if (trimmed.length > 200_000) {
        setKbNotice("合计超出 20 万字符，请精简后重试。");
        return;
      }
      if (!trimmed) {
        setKbNotice("所选文件为空，未导入词条。");
        return;
      }
      const ok = sessionStore.importKnowledgeDraft(files.map(f => f.name).join("、").slice(0, 200), trimmed);
      setKbNotice(ok ? `已导入 ${files.length} 份稿件，正在核对本场已完成的段落。建议需手动采纳。` : "发送失败，请确认连接状态。");
    } catch {
      setKbNotice("无法读取，请使用未加密的 Word 或 UTF-8 文本，单份不超过 8 MB。");
    }
  };

  const handleClearDraft = () => {
    if (sessionStore.clearKnowledgeDraft()) {
      setKbNotice("已清除临时发言稿词库。");
    }
  };

  const totalKbCount = (knowledge?.totalEntries ?? 0) + (knowledge?.draftEntries ?? 0);

  return (
    <section className="shrink-0 border-t border-divider px-3 py-2 text-xs">
      <button
        type="button"
        className="flex w-full items-center gap-2 py-1.5 text-[13px] font-medium"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Sparkles size={15} />
        小模型校对
        <span className={`ml-auto ${proofLlm?.status === "error" ? "text-[var(--danger)]" : "text-primary"}`}>
          {badge}
        </span>
        <ChevronDown size={14} className={expanded ? "rotate-180" : ""} />
      </button>
      {expanded && (
        <div className="grid max-h-[380px] min-w-0 gap-2 overflow-y-auto py-1 pr-0.5">
          <label className="flex cursor-pointer items-center gap-2 text-foreground">
            <input
              type="checkbox"
              className="accent-[var(--accent)]"
              checked={enabled}
              onChange={(event) => {
                setEnabled(event.target.checked);
                setDirty(true);
                setSavedNotice("");
              }}
            />
            启用句末建议（前文只读）
          </label>

          <div className="flex items-center gap-1.5">
            {PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => {
                  setBaseUrl(preset.url);
                  setDirty(true);
                  setSavedNotice("");
                }}
                className="rounded border border-divider bg-elevated px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
              >
                {preset.label}
              </button>
            ))}
          </div>

          <label className="grid min-w-0 gap-1 text-muted-foreground">
            接口地址（OpenAI 兼容）
            <input
              type="text"
              aria-label="接口地址"
              value={baseUrl}
              onChange={(event) => {
                setBaseUrl(event.target.value);
                setDirty(true);
                setSavedNotice("");
              }}
              placeholder="http://127.0.0.1:1234/v1"
              className="w-full rounded-md border border-divider bg-elevated px-2 py-1.5 text-foreground outline-none focus:border-[var(--accent)]"
            />
          </label>

          <label className="grid min-w-0 gap-1 text-muted-foreground">
            模型名（留空自动识别）
            <input
              type="text"
              aria-label="模型名"
              list="proof-llm-models"
              value={model}
              onChange={(event) => {
                setModel(event.target.value);
                setDirty(true);
                setSavedNotice("");
              }}
              placeholder={proofLlm?.activeModel || "自动使用已加载模型"}
              className="w-full rounded-md border border-divider bg-elevated px-2 py-1.5 text-foreground outline-none focus:border-[var(--accent)]"
            />
            {proofLlmTest?.models?.length ? (
              <datalist id="proof-llm-models">
                {proofLlmTest.models.map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
            ) : null}
          </label>

          <label className="grid min-w-0 gap-1 text-muted-foreground">
            API Key（本地可留空）
            <input
              type="password"
              aria-label="API Key"
              value={apiKey}
              onChange={(event) => {
                setApiKey(event.target.value);
                setDirty(true);
                setSavedNotice("");
              }}
              placeholder="本地服务无需填写"
              className="w-full rounded-md border border-divider bg-elevated px-2 py-1.5 text-foreground outline-none focus:border-[var(--accent)]"
            />
          </label>

          <div className="flex gap-1.5">
            <Button
              size="sm"
              variant="outline"
              disabled={!connected || !!proofLlmTesting}
              className="flex-1"
              onClick={handleTest}
            >
              {proofLlmTesting ? "测试中…" : "测试连接"}
            </Button>
            <Button
              size="sm"
              disabled={!connected}
              className="flex-1 bg-primary text-white disabled:opacity-50"
              onClick={handleSave}
            >
              保存设置
            </Button>
          </div>

          {proofLlmTest && (
            <p role="status" className={`leading-5 ${proofLlmTest.ok ? "text-primary" : "text-[var(--danger)]"}`}>
              {proofLlmTest.message}
            </p>
          )}
          {savedNotice && <p role="status" className="leading-5 text-muted-foreground">{savedNotice}</p>}
          {proofLlm?.status === "error" && proofLlm.detail && !proofLlmTest && (
            <p role="status" className="leading-5 text-[var(--danger)]">
              最近一次调用失败：{proofLlm.detail}（已自动回落内置校对）
            </p>
          )}
          <p className="leading-5 text-muted-foreground">
            推荐在 LM Studio 加载 1.7B–4B 的 4-bit 中文小模型（约占 1.5–2.5 GB 内存），未开启时自动回落内置校对。
          </p>

          <div className="mt-1 grid gap-1.5 border-t border-divider pt-2">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <BookOpen size={13} />
              <span>政企专名知识库</span>
              <span className="ml-auto text-[11px] text-primary">
                {knowledge ? `${totalKbCount} 词条` : "未加载"}
              </span>
            </div>

            <p className="leading-4 text-[11px] text-muted-foreground">
              {knowledge
                ? `常驻 ${knowledge.totalEntries} 条（${knowledge.files.length} 文件）· ${knowledge.pinyinReady ? "拼音模糊索引就绪" : "字面匹配"}`
                : "等待连接调度器…"}
            </p>

            {knowledge && knowledge.draftEntries > 0 && (
              <div className="flex items-center gap-1 rounded border border-divider bg-elevated px-2 py-1 text-[11px] text-foreground">
                <span className="min-w-0 flex-1 truncate" title={knowledge.draftFilename}>
                  临时稿：{knowledge.draftFilename || "已导入"}（+{knowledge.draftEntries}）
                </span>
                <button
                  type="button"
                  aria-label="清除临时发言稿"
                  disabled={!connected}
                  onClick={handleClearDraft}
                  className="shrink-0 text-muted-foreground hover:text-foreground disabled:opacity-40"
                >
                  <X size={12} />
                </button>
              </div>
            )}

            <input
              ref={draftInputRef}
              type="file"
              multiple accept=".doc,.docx,.txt,.md,text/plain,text/markdown"
              className="hidden"
              onChange={(event) => void handleDraftFileChange(event)}
            />

            <div className="flex gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={!connected}
                className="flex-1 gap-1 px-2 text-[11px]"
                onClick={handleReloadKb}
              >
                <RefreshCw size={12} />
                重载知识库
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!connected}
                className="flex-1 gap-1 px-2 text-[11px]"
                onClick={() => draftInputRef.current?.click()}
              >
                <Upload size={12} />
                导入发言稿
              </Button>
            </div>

            <p className="text-[11px] text-muted-foreground">可多选 Word 或文本，替换临时稿。采纳和撤销记录仅保存在本机。</p>
            {knowledge?.error && (
              <p role="status" className="leading-4 text-[11px] text-[var(--danger)]">
                词库警告：{knowledge.error}
              </p>
            )}
            {kbNotice && (
              <p role="status" className="leading-4 text-[11px] text-muted-foreground">
                {kbNotice}
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
