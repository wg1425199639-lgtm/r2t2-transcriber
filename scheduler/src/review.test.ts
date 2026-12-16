import { expect, it } from "vitest";
import { compare } from "./review.js";

it("ignores sentence punctuation and aligns nearby changes", () => {
  expect(compare("上午好，记者朋友。", "[00] 上午好记者朋友")).toEqual([]);
  const lines = compare("今天由小兰介绍有关情况稍后回答提问。", "[00] 今天由晓岚介绍有关情况\n[01] 稍后回答提问。");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("【小兰】");
  expect(lines[0]).toContain("【晓岚】");
});
it("keeps decimal point and percent differences visible", () => {
  const lines = compare("第一季度增长4.5%，欢迎记者朋友提问。", "[00] 第一季度增长45欢迎记者朋友提问。");
  expect(lines[0]).toContain(".5%");
});
it("handles a missing suffix, skipped silence and long outages", () => {
  expect(compare("上午好", "[01] （未检测到语音，请按需核听）\n[02] （未识别出文字，请按需核听）\n[03] 上午好谢谢")).toEqual(["[03]\n现场  上午好【】\n补转  上午好【谢谢】"]);
  expect(compare("早上好", "[01] " + "内容".repeat(500)).at(-1)).toContain("无法可靠对齐");
});
it("re-aligns after a mid-meeting outage longer than the local span", () => {
  const missing = "这是现场中途中断期间缺失的发言内容".repeat(25);
  const live = "开头完全一致的发言内容然后后面继续介绍第二项重点工作安排和下一步计划。";
  const timeline = `[00] 开头完全一致的发言内容\n[01] ${missing}\n[02] 然后后面继续介绍第三项重点工作安排和下一步计划。`;
  const lines = compare(live, timeline);
  expect(lines).toHaveLength(2);
  expect(lines.join("\n")).not.toContain("无法可靠对齐");
  expect(lines[1]).toContain("【二】");
  expect(lines[1]).toContain("【三】");
});
