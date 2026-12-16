// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TranscriptActions } from "./TranscriptActions";

afterEach(cleanup);
it("requires confirmation and offers a safe cancel path", () => {
  const clear = vi.fn();
  const { rerender } = render(<TranscriptActions disabled onClear={clear} />);
  const trigger = screen.getByText("清空记录");
  expect(trigger.hasAttribute("disabled")).toBe(true);
  rerender(<TranscriptActions disabled={false} onClear={clear} />);
  const dialog = document.querySelector("dialog")!;
  dialog.showModal = () => dialog.setAttribute("open", "");
  dialog.close = () => dialog.removeAttribute("open");
  fireEvent.click(trigger);
  expect(dialog.open).toBe(true);
  fireEvent.click(screen.getByText("取消"));
  expect(clear).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByText("确认清空"));
  expect(dialog.open).toBe(false);
  expect(clear).toHaveBeenCalledOnce();
});
