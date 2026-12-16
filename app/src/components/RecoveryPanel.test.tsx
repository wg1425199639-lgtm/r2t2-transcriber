// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { RecoveryPanel } from "./RecoveryPanel";
import * as session from "../store/session";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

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

it("opens the recordings directory independently of the recovery list and allows retry", async () => {
  const list = vi.spyOn(session.sessionStore, "listRecordings").mockReturnValue(true);
  vi.spyOn(session, "useSessionStore").mockReturnValue({
    ...session.sessionStore.getSnapshot(), sessionState: "running", connectionStatus: "connected",
  });
  const open = vi.mocked(invoke).mockRejectedValueOnce("无法打开录音文件夹").mockResolvedValueOnce(undefined);
  render(<RecoveryPanel />);
  const button = screen.getByRole("button", { name: "打开录音文件夹" });
  fireEvent.click(button);
  expect(open).toHaveBeenCalledWith("open_recordings_folder");
  expect((await screen.findByRole("alert")).textContent).toBe("无法打开录音文件夹");
  fireEvent.click(button);
  expect(open).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(list).not.toHaveBeenCalled();
});
