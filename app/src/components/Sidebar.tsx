import { ObsCaptionPanel } from "./ObsCaptionPanel";
import { ProofLlmPanel } from "./ProofLlmPanel";
import { RecoveryPanel } from "./RecoveryPanel";
import { version } from "../../package.json";
import { sessionStore, useControls } from "../store/session";
import { ExportPanel } from "./ExportPanel";
import type { ExportPanelProps } from "./ExportPanel";
import { HotwordEditor } from "./HotwordEditor";

export function Sidebar(props: ExportPanelProps) {
  const labels = { auto: "自动", host: "主持", statement: "发布", question: "记者提问", answer: "答问" };
  const { meeting, hotwords, background, appliesFromSegment } = useControls();

  return (
    <aside aria-label="侧边栏" className="relative isolate overflow-hidden shrink-0 w-[240px] select-none flex flex-col border-r border-[var(--border)] bg-[var(--bg-sidebar)] backdrop-blur-[24px] backdrop-saturate-[1.2]">
      <div className="h-11 shrink-0 flex items-center justify-end pr-3 text-[11px] text-muted-foreground" data-tauri-drag-region>
        R2T2 · v{version}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        <label className="mb-3 flex items-center justify-between text-xs">
          会议阶段
          <select className="max-w-[135px] rounded border border-divider bg-elevated p-1"
            value={meeting?.mode ?? "auto"}
            onChange={e => sessionStore.setMode(e.target.value as keyof typeof labels)}>
            {Object.entries(labels).map(([key, label]) =>
              <option key={key} value={key}>{label}{key === "auto" && meeting ? " · " + labels[meeting.phase] : ""}</option>)}
          </select>
        </label>
        <HotwordEditor
          hotwords={hotwords}
          background={background}
          appliesFromSegment={appliesFromSegment}
          onSave={sessionStore.setHotwords}
        />
      </div>
      <ObsCaptionPanel />
      <ProofLlmPanel />
      <RecoveryPanel />
      <ExportPanel {...props} />
    </aside>
  );
}
