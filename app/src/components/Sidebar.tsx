import { ObsCaptionPanel } from "./ObsCaptionPanel";
import { ProofLlmPanel } from "./ProofLlmPanel";
import { RecoveryPanel } from "./RecoveryPanel";
import { version } from "../../package.json";
import { sessionStore, useSessionStore } from "../store/session";
import { ExportPanel } from "./ExportPanel";
import type { ExportPanelProps } from "./ExportPanel";
import { HotwordEditor } from "./HotwordEditor";

export function Sidebar(props: ExportPanelProps) {
  const { hotwords, background, appliesFromSegment } = useSessionStore();

  return (
    <aside aria-label="侧边栏" className="relative isolate overflow-hidden shrink-0 w-[240px] select-none flex flex-col border-r border-[var(--border)] bg-[var(--bg-sidebar)] backdrop-blur-[24px] backdrop-saturate-[1.2]">
      <div className="h-11 shrink-0 flex items-center justify-end pr-3 text-[11px] text-muted-foreground" data-tauri-drag-region>
        R2T2 · v{version}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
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
