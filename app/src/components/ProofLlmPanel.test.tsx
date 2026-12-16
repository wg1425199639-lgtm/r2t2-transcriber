// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProofLlmPanel } from "./ProofLlmPanel";
import * as session from "../store/session";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("displays local knowledge base status, triggers hot reload, and clears draft terms", () => {
  const reload = vi.spyOn(session.sessionStore, "reloadKnowledge").mockReturnValue(true);
  const clearDraft = vi.spyOn(session.sessionStore, "clearKnowledgeDraft").mockReturnValue(true);

  const snapshot: session.SessionSnapshot = {
    ...session.sessionStore.getSnapshot(),
    connectionStatus: "connected",
    proofLlm: {
      enabled: true,
      baseUrl: "http://127.0.0.1:1235/v1",
      model: "qwen3-30b-a3b-instruct-2507-mlx",
      apiKey: "",
      status: "ready",
    },
    knowledge: {
      ready: true,
      totalEntries: 380,
      draftEntries: 12,
      draftFilename: "brief.md",
      files: [{ name: "policies.json", entries: 100, updatedAt: "2026-12-16" }],
      dir: "/tmp/knowledge",
      pinyinReady: true,
    },
  };
  vi.spyOn(session, "useSessionStore").mockReturnValue(snapshot);

  render(<ProofLlmPanel />);
  fireEvent.click(screen.getByText("小模型校对"));

  expect(screen.getByText("392 词条")).toBeTruthy();
  expect(screen.getByText(/常驻 380 条.*拼音模糊索引就绪/)).toBeTruthy();
  expect(screen.getByText(/临时稿：brief\.md（\+12）/)).toBeTruthy();

  fireEvent.click(screen.getByText("重载知识库"));
  expect(reload).toHaveBeenCalledOnce();

  fireEvent.click(screen.getByLabelText("清除临时发言稿"));
  expect(clearDraft).toHaveBeenCalledOnce();
});
