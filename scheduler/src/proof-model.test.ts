import { expect, it } from "vitest";
import { allowed } from "./proof-model.js";

it("accepts only strong phonetic matches and protects names and hotwords", () => {
  expect(allowed("出席新闻发步会", 5, "布", .99, ["bu"], ["bu"], [])).toBe(true);
  expect(allowed("出席新闻发步会", 5, "布", .99, ["bu"], ["bu"], ["发步会"])).toBe(false);
  expect(allowed("出席新闻发步会", 5, "布", .99, ["bu"], ["bu"], ["发步会议"])).toBe(false);
  expect(allowed("欢迎周步先生", 3, "布", .999, ["bu"], ["bu"], [])).toBe(false);
  expect(allowed("今年经济发站", 5, "展", .998, ["zan"], ["zhan"], [])).toBe(true);
  expect(allowed("今年经济发站", 5, "展", .99, ["zan"], ["zhan"], [])).toBe(false);
  expect(allowed("今年经济发站", 5, "展", .999, ["kan"], ["zhan"], [])).toBe(false);
});

it("protects numbers, negation, numbers next to units, and quoted text", () => {
  for (const [text, from, to] of [["预计一亿元", "一", "依"], ["并不认同", "不", "部"],
    ["10箱货物", "箱", "相"], ["《今天开慕》", "慕", "幕"]]) {
    expect(allowed(text!, text!.indexOf(from!), to!, 1, ["same"], ["same"], [])).toBe(false);
  }
});
