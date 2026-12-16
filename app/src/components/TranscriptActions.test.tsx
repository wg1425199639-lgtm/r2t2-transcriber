// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Segment } from "./Segment";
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


it("shows the correction in place with a one-click path to the original", () => {
  const undo = vi.fn();
  const segment = { segmentId: 1, startedAtMs: 0, active: true, text: "新闻发步会开始了",
    edits: [{ from: "步", to: "布", offset: 3 }] };
  const { container, rerender } = render(<Segment segment={segment} hotwords={["新闻"]} onUndo={undo} />);
  expect(container.querySelector("p")?.textContent).toBe("新闻发布会开始了");
  fireEvent.click(screen.getByTitle("原文「步」，点击还原"));
  expect(undo).toHaveBeenCalledWith(segment, 3);
  rerender(<Segment segment={segment} hotwords={["新闻"]} />);
  expect(container.querySelector("p")?.textContent).toBe("新闻发步会开始了");
});

it("renders multi-character span edits and restores the full original phrase on click", () => {
  const undo = vi.fn();
  const segment = {
    segmentId: 2,
    startedAtMs: 0,
    active: false,
    text: "已经吃了三十六局了",
    edits: [{ from: "三十六局", to: "36G", offset: 4 }],
  };
  const { container } = render(<Segment segment={segment} hotwords={[]} onUndo={undo} />);
  expect(container.querySelector("p")?.textContent).toBe("已经吃了36G了");
  fireEvent.click(screen.getByTitle("原文「三十六局」，点击还原"));
  expect(undo).toHaveBeenCalledWith(segment, 4);
});

it("keeps pending edits out of the paragraph until explicitly accepted", () => {
  const segment = { segmentId: 1, startedAtMs: 1, active: false, text: "新闻发步会",
    edits: [{ offset: 3, from: "步", to: "布", pending: true }] };
  const accept = vi.fn(), ignore = vi.fn();
  const { container } = render(<Segment segment={segment} hotwords={[]} onAccept={accept} onUndo={ignore} />);
  expect(container.querySelector("p")?.textContent).toBe("新闻发步会");
  fireEvent.click(screen.getByText(/采纳/));
  expect(accept).toHaveBeenCalledWith(segment, 3);
  fireEvent.click(screen.getByText("忽略"));
  expect(ignore).toHaveBeenCalledWith(segment, 3);
});
