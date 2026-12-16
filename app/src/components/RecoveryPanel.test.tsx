// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RecoveryPanel } from "./RecoveryPanel";
import * as session from "../store/session";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("selects a recording, shows progress and allows cancellation", () => {
  const list = vi.spyOn(session.sessionStore, "listRecordings").mockReturnValue(true);
  const start = vi.spyOn(session.sessionStore, "recover").mockReturnValue(true);
  const cancel = vi.spyOn(session.sessionStore, "cancelRecovery").mockReturnValue(true);
  const snapshot: session.SessionSnapshot = {
    ...session.sessionStore.getSnapshot(), connectionStatus: "connected", sessionState: "idle",
    warmedUp: true, recoveryFiles: [
      { id: "one", saved: 123456, seconds: 70, pending: false },
      { id: "two", saved: 100000, seconds: 60, pending: true },
    ],
  };
  const hook = vi.spyOn(session, "useSessionStore").mockReturnValue(snapshot);
  const { rerender } = render(<RecoveryPanel />);
  fireEvent.click(screen.getByText("会后补转"));
  expect(list).toHaveBeenCalledOnce();
  fireEvent.change(screen.getByLabelText("选择录音"), {target: {value: "two"}});
  fireEvent.click(screen.getByText("开始补转"));
  expect(start).toHaveBeenCalledWith("two");
  hook.mockReturnValue({ ...snapshot, recovery: {
    type: "recovery.status", id: "two", phase: "running", percent: 58, message: "正在补转",
  } });
  rerender(<RecoveryPanel />);
  expect(screen.getByRole("progressbar").getAttribute("value")).toBe("58");
  fireEvent.click(screen.getByText("取消补转"));
  expect(cancel).toHaveBeenCalledOnce();
});
