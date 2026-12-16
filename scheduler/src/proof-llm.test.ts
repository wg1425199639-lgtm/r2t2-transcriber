import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProofLlmStore } from "./proof-llm-store.js";
import {
  ProofLlmService,
  buildUserPrompt,
  extractSpanEdits,
  parseLlmJson,
  stripThinking,
  testLlmConnection,
} from "./proof-llm.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("proof-llm parsing and diff guardrails", () => {
  it("strips thinking blocks and fenced JSON", () => {
    expect(stripThinking("<think>先分析一下</think>\n{\"current\":\"你好\"}")).toBe("{\"current\":\"你好\"}");
    expect(parseLlmJson("<think>reasoning</think>\n```json\n{\"current\":\"一般\",\"previous\":\"人名\"}\n```")).toEqual({
      current: "一般",
      previous: "人名",
    });
  });

  it("extracts real-world contextual and cross-script ASR edits", () => {
    expect(extractSpanEdits("政策以及领导的人民不出错", "政策以及领导的人名不出错")).toEqual([
      { offset: 8, from: "民", to: "名" },
    ]);
    expect(extractSpanEdits("这个发言稿其实一八是定稿可能都是在开始之前。", "这个发言稿其实一般是定稿可能都是在开始之前。")).toEqual([
      { offset: 8, from: "八", to: "般" },
    ]);
    expect(extractSpanEdits("已经吃了三十六局了。", "已经吃了36G了。")).toEqual([
      { offset: 4, from: "三十六局", to: "36G" },
    ]);
    // Repeated-character substitution must preserve exact length ("食物五" -> "十五五", not "十五").
    expect(extractSpanEdits("今年是食物五规划开局之年", "今年是十五五规划开局之年")).toEqual([
      { offset: 3, from: "食物", to: "十五" },
    ]);
  });

  it("blocks digit alterations, paraphrases, filler deletions, and protected hotwords", () => {
    expect(extractSpanEdits("2026年增长了15%", "2025年增长了50%")).toEqual([]);
    expect(extractSpanEdits("这个发言稿其实一八是定稿可能都是在开始之前。", "发言稿通常在开场前就已定稿。")).toEqual([]);
    expect(extractSpanEdits("嗯，这个其实就是这样", "其实就是这样")).toEqual([]);
    expect(extractSpanEdits("我们的品牌叫环镜科技。", "我们的品牌叫环境科技。", ["环镜科技"])).toEqual([]);
    // Fixing an error INTO a hotword is allowed.
    expect(extractSpanEdits("领导的人民不出错", "领导的人名不出错", ["人名"])).toEqual([
      { offset: 4, from: "民", to: "名" },
    ]);
  });

  it("builds user prompt with compact knowledge hints without exceeding budget", () => {
    const prompt = buildUserPrompt({
      context: [],
      previous: "昨天郑善杰在会上指出",
      current: "要加快培育新智生产力",
      hotwords: ["十五五"],
      background: "政企工作会",
      knowledge: [
        { term: "新质生产力", category: "政策热词", desc: "以创新为主导的先进生产力质态", score: 1.2, matchedSpan: "新智生产力", exactHit: false, source: "kb" },
        { term: "郑栅洁", category: "部委负责人", desc: "国家发改委主任", score: 1.15, matchedSpan: "郑善杰", exactHit: false, source: "kb" },
      ],
    });
    expect(prompt).toContain("参考专名与政策词库");
    expect(prompt).toContain("新质生产力（以创新为主导的先进生产力质态）");
    expect(prompt).toContain("郑栅洁（国家发改委主任）");
  });

  it("persists and normalizes LLM config atomically", () => {
    const dir = mkdtempSync(join(tmpdir(), "r2t2-proof-llm-"));
    dirs.push(dir);
    const file = join(dir, "proof-llm.json");
    const store = new ProofLlmStore(file);
    expect(store.load()).toEqual({
      enabled: false,
      baseUrl: "http://127.0.0.1:1234/v1",
      model: "",
      apiKey: "",
    });
    store.set({ enabled: true, baseUrl: " http://127.0.0.1:11434/v1/ ", model: " qwen3:4b ", apiKey: " secret " });
    const reloaded = new ProofLlmStore(file).load();
    expect(reloaded).toEqual({
      enabled: true,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen3:4b",
      apiKey: "secret",
    });
  });
});

describe("ProofLlmService against local OpenAI-compatible server", () => {
  it("auto-detects model, returns current and retroactive previous edits, and handles failure", async () => {
    let failMode: "none" | "error" | "truncated" = "none";
    let lastMaxTokens = 0;
    let lastUserContent = "";
    const server = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          data: [
            { id: "phonon-40m-multilingual" },
            { id: "qwen4-35b-a3b-dflash2" },
            { id: "qwen4-35b-a3b" },
            { id: "text-embedding-nomic-embed-text-v1.5" },
          ],
        }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        if (failMode === "error") {
          res.writeHead(500);
          res.end("boom");
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            max_tokens?: number;
            messages?: Array<{ role: string; content: string }>;
          };
          lastMaxTokens = parsedBody.max_tokens ?? 0;
          lastUserContent = parsedBody.messages?.find(m => m.role === "user")?.content ?? "";
          res.writeHead(200, { "Content-Type": "application/json" });
          if (failMode === "truncated") {
            res.end(JSON.stringify({
              choices: [{
                finish_reason: "length",
                message: { content: "", reasoning_content: "still thinking..." },
              }],
            }));
            return;
          }
          res.end(JSON.stringify({
            choices: [{
              finish_reason: "stop",
              message: {
                reasoning_content: "核对上下文",
                content: JSON.stringify({
                  previous: "政策以及领导的人名不出错",
                  current: "这个发言稿其实一般是定稿",
                }),
              },
            }],
          }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    try {
      const tested = await testLlmConnection({ baseUrl, model: "", apiKey: "" });
      expect(tested.ok).toBe(true);
      expect(tested.activeModel).toBe("qwen4-35b-a3b");

      const statuses: string[] = [];
      const service = new ProofLlmService(
        { enabled: true, baseUrl, model: "", apiKey: "" },
        (state) => statuses.push(state.status),
      );

      const okResult = await new Promise<{ ok: boolean; currentEdits: unknown[]; previousEdits: unknown[] }>((resolve) => {
        service.submit({
          context: ["今天聊一聊语音转写"],
          previous: "政策以及领导的人民不出错",
          current: "这个发言稿其实一八是定稿",
          hotwords: [],
          background: "",
          knowledge: [
            { term: "新质生产力", category: "政策热词", desc: "先进生产力质态", score: 1.2, matchedSpan: "新智生产力", exactHit: false, source: "kb" },
          ],
          done: resolve,
        });
      });

      expect(lastMaxTokens).toBeGreaterThanOrEqual(1024);
      expect(lastUserContent).toContain("新质生产力（先进生产力质态）");
      expect(okResult).toEqual({
        ok: true,
        previousEdits: [{ offset: 8, from: "民", to: "名" }],
        currentEdits: [{ offset: 8, from: "八", to: "般" }],
      });

      failMode = "truncated";
      const truncatedResult = await new Promise<{ ok: boolean; detail?: string }>((resolve) => {
        service.submit({
          context: [],
          current: "测试思考截断提示",
          hotwords: [],
          background: "",
          done: resolve,
        });
      });
      expect(truncatedResult.ok).toBe(false);
      expect(truncatedResult.detail).toContain("截断");

      failMode = "error";
      // Trivial 1-2 char filler segments skip the HTTP call altogether.
      const trivialResult = await new Promise<{ ok: boolean; currentEdits: unknown[]; previousEdits: unknown[] }>((resolve) => {
        service.submit({
          context: [],
          current: "嗯。",
          hotwords: [],
          background: "",
          done: resolve,
        });
      });
      expect(trivialResult).toEqual({ ok: true, currentEdits: [], previousEdits: [] });

      const errResult = await new Promise<{ ok: boolean; currentEdits: unknown[]; previousEdits: unknown[] }>((resolve) => {
        service.submit({
          context: [],
          current: "测试失败回落",
          hotwords: [],
          background: "",
          done: resolve,
        });
      });
      expect(errResult.ok).toBe(false);
      expect(statuses).toContain("error");
      service.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
