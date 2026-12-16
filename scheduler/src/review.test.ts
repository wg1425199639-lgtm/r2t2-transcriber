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
  expect(compare("上午好", "[01] （未检测到语音，请按需核听）\n[02] 上午好谢谢")).toEqual(["[02]\n现场  上午好【】\n补转  上午好【谢谢】"]);
  expect(compare("早上好", "[01] " + "内容".repeat(500)).at(-1)).toContain("无法可靠对齐");
});
