import { describe, expect, it } from "vitest";
import { LiveGuard, Meeting, anomaly, retryPlain } from "./meeting.js";
import type { AsrAdapter } from "./asr/adapter.js";

describe("meeting prompts", () => {
  it("holds the question phase through empty segments until an answer", () => {
    const meeting = new Meeting();
    const plan = () => meeting.plan("auto", ["小明明", "科技园区"], "绝不能注入长背景");
    meeting.observe("首先有请这位先生介绍有关情况");
    expect(plan().phase).toBe("statement");
    meeting.observe("下面请继续提问");
    meeting.observe("有请第二排这位记者");
    meeting.observe("");
    expect(plan()).toEqual({ phase: "question", context: "" });
    meeting.observe("科技园区怎么走？谢谢！");
    expect(plan()).toEqual({ phase: "answer", context: "科技园区" });
    expect(meeting.plan("question", ["科技园区"], "")).toEqual({ phase: "question", context: "" });
  });

  it("retrieves late entries without emitting background", () => {
    const meeting = new Meeting();
    meeting.observe("参观制造中心");
    const words = Array.from({length: 3000}, (_, i) => "样本" + i);
    const plan = meeting.plan("statement", [...words, "智能制造"], "不要逐字复述", ["制造中心"]);
    expect(plan.context).toContain("智能制造");
    expect(plan.context).toContain("制造中心");
    expect(plan.context.length).toBeLessThanOrEqual(24);
    expect(plan.context).not.toContain("复述");
  });

  it("holds a split prompt echo, releases a legitimate name and detects late loops", () => {
    const guard = new LiveGuard("王小明, 李小红, 赵小强");
    for (const c of "王小明， 李小红， 赵小强") expect(guard.push(c)).toBe("");
    expect(guard.reason).toBeTruthy();
    expect(anomaly("红色、黄色、绿色", "红色, 黄色, 绿色")).toBeTruthy();
    const safe = new LiveGuard(guard.context);
    expect(safe.push("王小明")).toBe("");
    expect(safe.push("先生发言")).toBe("王小明先生发言");
    expect(anomaly("稍等一下".repeat(5), "")).toBeTruthy();
    expect(anomaly("好好好，谢谢。", "")).toBeUndefined();
  });

  it("opens one unprompted stream and finishes the original frames in order", async () => {
    const frames: number[] = [];
    const adapter: AsrAdapter = {
      async start() {}, async stop() {},
      async openSession(options) {
        expect(options.context).toBe("");
        let send: (text: string) => void;
        return {
          onDelta(cb) { send = cb; }, onFinal() {}, onError() {}, abort() {},
          pushAudio(frame) { frames.push(frame.length); },
          async finish() { send("真实问题"); },
        };
      },
    };
    expect(await retryPlain(adapter, [Buffer.alloc(10), Buffer.alloc(2)], 160, 100)).toBe("真实问题");
    expect(frames).toEqual([10, 2]);
  });
});
