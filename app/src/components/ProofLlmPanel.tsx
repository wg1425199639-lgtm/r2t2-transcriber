import { ChevronDown, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { sessionStore, useSessionStore } from "../store/session";
import { Button } from "./ui/button";

const PRESETS = [
  { label: "LM Studio", url: "http://127.0.0.1:1234/v1" },
  { label: "Ollama", url: "http://127.0.0.1:11434/v1" },
] as const;

export function ProofLlmPanel() {
  const { proofLlm, proofLlmTest, proofLlmTesting, connectionStatus } = useSessionStore();
  const [expanded, setExpanded] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [baseUrl, setBaseUrl] = useState("http://127.0.0.1:1234/v1");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [dirty, setDirty] = useState(false);
  const [savedNotice, setSavedNotice] = useState("");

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
        <div className="grid max-h-[280px] min-w-0 gap-2 overflow-y-auto py-1 pr-0.5">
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
            启用句末纠错（含上一句回改）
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
        </div>
      )}
    </section>
  );
}
