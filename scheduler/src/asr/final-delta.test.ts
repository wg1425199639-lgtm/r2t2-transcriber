import { expect, it } from "vitest";
import { finalDelta } from "./r2t2-adapter.js";

it("does not append stable text twice after an earlier revision", () => {
  expect(finalDelta("全力支持本次科技创新活动", "权力支持本次科技创新活动开幕")).toBe("开幕");
  expect(finalDelta("今天。", "今天")).toBe("");
  expect(finalDelta("今天", "今天继续")).toBe("继续");
  expect(finalDelta("今天", "今天今天")).toBe("今天");
  expect(finalDelta("发布消息", "发布新闻")).toBe("新闻");
  expect(finalDelta("𠀀乙", "𠀀丙")).toBe("丙");
});
