import { Check, ChevronDown, Copy, Tv } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { sessionStore, useSessionStore } from "../store/session";
import { Button } from "./ui/button";

const OBS_CAPTION_URL = "http://127.0.0.1:47800/caption";
const SIZE_PRESETS = [24, 36, 48, 64] as const;
const FONT_OPTIONS = [
  { value: "heiti", label: "冬青黑体（推荐·易读）" },
  { value: "sarasa", label: "更纱黑体（清晰屏显）" },
  { value: "pingfang", label: "苹方（柔和圆润）" },
  { value: "songti", label: "宋体（典雅衬线）" },
] as const;

export function ObsCaptionPanel() {
  const { captionStyle, connectionStatus } = useSessionStore();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const connected = connectionStatus === "connected";

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const updateStyle = (patch: Partial<typeof captionStyle>) => {
    if (!connected) return;
    sessionStore.setCaptionStyle({ ...captionStyle, ...patch });
  };

  const copyUrl = async () => {
    try {
      await navigator.clipboard.writeText(OBS_CAPTION_URL);
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section className="shrink-0 border-t border-divider px-3 py-2 text-xs">
      <button
        type="button"
        className="flex w-full items-center gap-2 py-1.5 text-[13px] font-medium"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Tv size={15} />
        OBS 字幕
        <span className="ml-auto tabular-nums text-muted-foreground">{captionStyle.fontSize}px</span>
        <ChevronDown size={14} className={expanded ? "rotate-180" : ""} />
      </button>
      {expanded && (
        <div className="grid min-w-0 gap-2.5 py-1">
          <label className="grid gap-1 text-muted-foreground">
            <span className="flex items-center justify-between">
              <span>字号大小</span>
              <span className="tabular-nums text-foreground">{captionStyle.fontSize} px</span>
            </span>
            <input
              type="range"
              aria-label="OBS 字幕字号"
              min={16}
              max={96}
              step={2}
              disabled={!connected}
              value={captionStyle.fontSize}
              onChange={(event) => updateStyle({ fontSize: Number(event.target.value) })}
              className="w-full accent-[var(--accent)]"
            />
          </label>

          <div className="flex items-center gap-1.5">
            {SIZE_PRESETS.map((size) => (
              <button
                key={size}
                type="button"
                disabled={!connected}
                onClick={() => updateStyle({ fontSize: size })}
                className={`flex-1 rounded border py-0.5 text-[11px] tabular-nums transition-colors ${
                  captionStyle.fontSize === size
                    ? "border-[var(--accent)] bg-[var(--accent)]/15 text-foreground"
                    : "border-divider bg-elevated text-muted-foreground hover:text-foreground"
                }`}
              >
                {size}
              </button>
            ))}
          </div>

          <label className="grid gap-1 text-muted-foreground">
            字幕字体
            <select
              aria-label="OBS 字幕字体"
              disabled={!connected}
              value={captionStyle.fontPreset}
              onChange={(event) => updateStyle({ fontPreset: event.target.value as typeof captionStyle.fontPreset })}
              className="w-full rounded-md border border-divider bg-elevated px-2 py-1.5 text-foreground"
            >
              {FONT_OPTIONS.map((item) => (
                <option key={item.value} value={item.value}>{item.label}</option>
              ))}
            </select>
          </label>

          <div className="grid grid-cols-2 gap-2">
            <label className="grid gap-1 text-muted-foreground">
              显示行数
              <select
                aria-label="OBS 字幕行数"
                disabled={!connected}
                value={captionStyle.maxLines}
                onChange={(event) => updateStyle({ maxLines: Number(event.target.value) })}
                className="w-full rounded-md border border-divider bg-elevated px-2 py-1 text-foreground"
              >
                {[1, 2, 3, 4].map((lines) => (
                  <option key={lines} value={lines}>{lines} 行</option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-muted-foreground">
              单句字数
              <input
                type="number"
                aria-label="OBS 字幕单句字数"
                min={12}
                max={80}
                step={2}
                disabled={!connected}
                value={captionStyle.maxChars}
                onChange={(event) => {
                  const n = Math.round(Number(event.target.value));
                  if (Number.isFinite(n) && n >= 12 && n <= 80) updateStyle({ maxChars: n });
                }}
                className="w-full rounded-md border border-divider bg-elevated px-2 py-1 tabular-nums text-foreground"
              />
            </label>
          </div>

          <Button size="sm" variant="outline" onClick={() => void copyUrl()}>
            {copied ? <Check size={14} /> : <Copy size={14} />}
            {copied ? "已复制 OBS 字幕地址" : "复制 OBS 字幕地址"}
          </Button>
          <p className="leading-5 text-muted-foreground">
            调节后 OBS 浏览器源即时生效，无需刷新。也可在地址后加 ?size=48&lines=2 为不同场景单独设定。
          </p>
        </div>
      )}
    </section>
  );
}
