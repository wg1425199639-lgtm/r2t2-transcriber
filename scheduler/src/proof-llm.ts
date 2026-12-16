import type { Edit } from "./proof-model.js";
import { normalizeBaseUrl, type ProofLlmConfig } from "./proof-llm-store.js";
import { formatKnowledgeHint, type KnowledgeMatch } from "./phonetic-rag.js";

export type ProofLlmStatus = "disabled" | "ready" | "error";

export interface ProofLlmTestResult {
  ok: boolean;
  models: string[];
  activeModel?: string;
  message: string;
}

export interface ProofLlmCheckRequest {
  context: string[];
  previous?: string;
  current: string;
  hotwords: string[];
  background: string;
  knowledge?: KnowledgeMatch[];
  done: (result: { ok: boolean; currentEdits: Edit[]; previousEdits: Edit[]; detail?: string }) => void;
}

const REQUEST_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 5_000;
const MAX_QUEUE_SIZE = 3;
const MAX_SPAN_LEN = 8;
const NON_CHAT_MODEL = /(?:^|[-_/])(embed|embedding|rerank|phonon|whisper|tts|asr|dflash\d*)(?:$|[-_/.])/i;

const PUNCT_ONLY = /^[\s，。！？；：、“”‘’（）()《》【】\[\],.!?;:'"\-—…·、]+$/;
const DIGITS_ONLY = /^[0-9０-９.,]+$/;
const HAS_HAN_OR_ALNUM = /[一-鿿A-Za-z0-9]/;
const TRIVIAL_SEGMENT = /^[\s，。！？；：、,.!?;:~…]*([嗯啊哦呃哎唉哈嘿呵对好是的呢吧嘛呀哟他她它我你这那]|好的|可以|是的|对的|没有|那个|这个|就是|然后|因为|所以)?[\s，。！？；：、,.!?;:~…]*$/;

const SYSTEM_PROMPT = [
  "你是中文实时语音转写纠错助手。",
  "任务：结合上下文、热词与参考词库，只修正明显的同音字、近音词、ASR误识别和专名/热词错误。",
  "示例：“领导的人民不出错”→“领导的人名不出错”；“其实一八是定稿”→“其实一般是定稿”；“吃了三十六局”→“吃了36G”。",
  "严格要求：",
  "1. 禁止改写句式、润色口语、删减重复词、合并或改写句子意思。",
  "2. 不要随意修改未出错的数字、金额、日期或正常词语；参考词库仅用于修正明显的同音/近音专名或政策误听，严禁将语义正常的常用词误改为领导人名或地名。",
  "3. 仅输出严格 JSON 对象，不要解释，不要 markdown 代码块。",
  '4. 格式：{"current":"纠错后的当前句","previous":"纠错后的上一句（仅当提供了上一句且结合当前句确有明显误识别时修改，否则原样返回）"}',
  "5. 若某句无需修改，必须逐字原样返回。",
  "6. 内部判断保持极简，直接输出 JSON，不要反复推敲。",
].join("\n");

function pickDefaultModel(models: readonly string[]): string | undefined {
  return models.find(id => !NON_CHAT_MODEL.test(id)) ?? models[0];
}

function authHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;
  return headers;
}

export function stripThinking(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .trim();
}

export function parseLlmJson(raw: string): { current?: string; previous?: string } | null {
  const cleaned = stripThinking(raw)
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const tryParse = (candidate: string): { current?: string; previous?: string } | null => {
    try {
      const value = JSON.parse(candidate) as Record<string, unknown>;
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      return {
        current: typeof value.current === "string" ? value.current : undefined,
        previous: typeof value.previous === "string" ? value.previous : undefined,
      };
    } catch {
      return null;
    }
  };
  const direct = tryParse(cleaned);
  if (direct) return direct;
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) return tryParse(cleaned.slice(start, end + 1));
  return null;
}

function overlapsHotword(text: string, start: number, end: number, hotwords: readonly string[]): boolean {
  for (const word of hotwords) {
    if (!word) continue;
    let fromIndex = Math.max(0, start - word.length + 1);
    while (fromIndex < end) {
      const at = text.indexOf(word, fromIndex);
      if (at < 0 || at >= end) break;
      if (at + word.length > start) return true;
      fromIndex = at + 1;
    }
  }
  return false;
}

/**
 * Compute character-level LCS diff and extract compact, safe replacement spans.
 * Rejects paraphrases, pure insertions/deletions, punctuation-only noise,
 * standalone digit alterations, and edits overlapping protected hotwords.
 */
export function extractSpanEdits(
  original: string,
  corrected: string,
  protectedWords: readonly string[] = [],
): Edit[] {
  const src = original.trim();
  const dst = corrected.trim();
  if (!src || !dst || src === dst) return [];
  if (original.length > 400 || dst.length > 480) return [];
  if (Math.abs(dst.length - original.length) > Math.max(4, Math.floor(original.length * 0.25))) return [];

  // Re-attach original leading/trailing whitespace so offsets always index raw `original`.
  const lead = original.match(/^\s*/)?.[0] ?? "";
  const trail = original.match(/\s*$/)?.[0] ?? "";
  const alignedDst = `${lead}${dst}${trail}`;
  if (alignedDst === original) return [];

  const a = Array.from(original);
  const b = Array.from(alignedDst);
  const m = a.length;
  const n = b.length;

  // Map codepoint indices back to UTF-16 offsets in `original`.
  const utf16Offsets = new Array<number>(m + 1);
  utf16Offsets[0] = 0;
  for (let i = 0; i < m; i++) utf16Offsets[i + 1] = utf16Offsets[i]! + a[i]!.length;

  // Classic LCS DP table (m, n <= 480 -> <= 230k cells, < 2ms in JS).
  const stride = n + 1;
  const dp = new Uint16Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[row + j] = (dp[nextRow + j + 1]! + 1);
      } else {
        const down = dp[nextRow + j]!;
        const right = dp[row + j + 1]!;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  // Reconstruct coalesced changed spans.
  const rawSpans: Array<{ aStart: number; aEnd: number; bStart: number; bEnd: number }> = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    const aStart = i;
    const bStart = j;
    while (i < m || j < n) {
      if (i < m && j < n && a[i] === b[j]) break;
      const down = i < m ? dp[(i + 1) * stride + j]! : -1;
      const right = j < n ? dp[i * stride + (j + 1)]! : -1;
      const diag = i < m && j < n ? dp[(i + 1) * stride + (j + 1)]! : -1;
      if (i < m && j < n && down === right && down === diag) {
        // Prefer 1-to-1 substitution alignment when LCS length ties (e.g. "食物五" -> "十五五").
        i++;
        j++;
      } else if (i < m && (j >= n || down >= right)) {
        i++;
      } else {
        j++;
      }
    }
    rawSpans.push({ aStart, aEnd: i, bStart, bEnd: j });
  }

  // Merge spans separated only by 1 whitespace/punctuation char if either side is short,
  // otherwise keep clean minimal spans.
  const edits: Edit[] = [];
  let changedOriginalChars = 0;
  let changedTargetChars = 0;

  for (const span of rawSpans) {
    const from = a.slice(span.aStart, span.aEnd).join("");
    const to = b.slice(span.bStart, span.bEnd).join("");
    if (!from || !to) {
      // Reject pure insertions or pure deletions (prevents rewriting or hallucinating extra words).
      changedOriginalChars += from.length;
      changedTargetChars += to.length;
      continue;
    }
    if (from === to) continue;
    if (PUNCT_ONLY.test(from) && PUNCT_ONLY.test(to)) continue;
    if (!HAS_HAN_OR_ALNUM.test(from) || !HAS_HAN_OR_ALNUM.test(to)) continue;
    if (DIGITS_ONLY.test(from) && DIGITS_ONLY.test(to)) continue;
    if (from.length > MAX_SPAN_LEN || to.length > MAX_SPAN_LEN) return [];

    const offset = utf16Offsets[span.aStart]!;
    const endOffset = utf16Offsets[span.aEnd]!;
    if (overlapsHotword(original, offset, endOffset, protectedWords)) continue;

    changedOriginalChars += from.length;
    changedTargetChars += to.length;
    edits.push({ offset, from, to });
  }

  const maxChanged = Math.max(6, Math.floor(original.length * 0.3));
  if (changedOriginalChars > maxChanged || changedTargetChars > maxChanged) return [];
  return edits;
}

export function buildUserPrompt(params: {
  context: string[];
  previous?: string;
  current: string;
  hotwords: string[];
  background: string;
  knowledge?: readonly KnowledgeMatch[];
}): string {
  const parts: string[] = [];
  if (params.hotwords.length) parts.push(`热词（优先保留或纠错为这些词）：${params.hotwords.slice(0, 40).join("、")}`);
  if (params.knowledge?.length) {
    const hint = formatKnowledgeHint(params.knowledge);
    if (hint) parts.push(hint);
  }
  if (params.background.trim()) parts.push(`背景：${params.background.trim().slice(0, 120)}`);
  if (params.context.length) parts.push(`更早上下文（只读，不要输出）：\n${params.context.join("\n")}`);
  if (params.previous) parts.push(`上一句（previous）：${params.previous}`);
  parts.push(`当前句（current）：${params.current}`);
  return parts.join("\n");
}

function describeFetchError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "连接或推理超时";
    const cause = error.cause as { code?: string } | undefined;
    if (cause?.code === "ECONNREFUSED") return "未连接到本地模型服务，请确认 LM Studio / Ollama 已开启本地接口";
    return error.message;
  }
  return "请求失败";
}

export async function fetchAvailableModels(
  baseUrl: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const url = `${normalizeBaseUrl(baseUrl)}/models`;
  const timeout = AbortSignal.timeout(TEST_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(url, {
    method: "GET",
    headers: authHeaders(apiKey),
    signal: combined,
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const payload = (await response.json()) as { data?: Array<{ id?: unknown }> };
  const models = Array.isArray(payload?.data)
    ? payload.data.map(item => (typeof item?.id === "string" ? item.id.trim() : "")).filter(Boolean)
    : [];
  return models;
}

export async function testLlmConnection(
  config: Pick<ProofLlmConfig, "baseUrl" | "model" | "apiKey">,
): Promise<ProofLlmTestResult> {
  try {
    const models = await fetchAvailableModels(config.baseUrl, config.apiKey);
    const chosen = config.model.trim() || pickDefaultModel(models);
    if (!chosen) {
      return {
        ok: false,
        models: [],
        message: "已连上接口，但当前未加载任何模型，请先在 LM Studio / Ollama 中加载一个小模型。",
      };
    }
    if (config.model.trim() && models.length > 0 && !models.includes(config.model.trim())) {
      return {
        ok: true,
        models,
        activeModel: config.model.trim(),
        message: `接口可达，但模型列表未包含「${config.model.trim()}」（当前已加载：${models.slice(0, 3).join("、")}）。`,
      };
    }
    return {
      ok: true,
      models,
      activeModel: chosen,
      message: `连接成功，将使用模型：${chosen}`,
    };
  } catch (error) {
    return {
      ok: false,
      models: [],
      message: describeFetchError(error),
    };
  }
}

export class ProofLlmService {
  private config: ProofLlmConfig;
  private status: ProofLlmStatus = "disabled";
  private activeModel?: string;
  private detail?: string;
  private queue: ProofLlmCheckRequest[] = [];
  private running = false;
  private controller?: AbortController;

  constructor(
    initialConfig: ProofLlmConfig,
    private readonly onStatus: (state: {
      config: ProofLlmConfig;
      status: ProofLlmStatus;
      activeModel?: string;
      detail?: string;
    }) => void,
  ) {
    this.config = { ...initialConfig };
    this.status = initialConfig.enabled ? "ready" : "disabled";
    this.activeModel = initialConfig.model || undefined;
  }

  getState() {
    return {
      config: { ...this.config },
      status: this.status,
      activeModel: this.activeModel,
      detail: this.detail,
    };
  }

  updateConfig(next: ProofLlmConfig): void {
    this.controller?.abort();
    this.controller = undefined;
    for (const item of this.queue) item.done({ ok: false, currentEdits: [], previousEdits: [] });
    this.queue = [];
    this.config = { ...next };
    this.activeModel = next.model || undefined;
    this.detail = undefined;
    this.status = next.enabled ? "ready" : "disabled";
    this.emit();
  }

  submit(job: ProofLlmCheckRequest): void {
    if (!this.config.enabled) {
      job.done({ ok: false, currentEdits: [], previousEdits: [] });
      return;
    }
    if (!job.previous && TRIVIAL_SEGMENT.test(job.current)) {
      job.done({ ok: true, currentEdits: [], previousEdits: [] });
      return;
    }
    if (this.queue.length >= MAX_QUEUE_SIZE) {
      const dropped = this.queue.shift();
      dropped?.done({ ok: false, currentEdits: [], previousEdits: [] });
    }
    this.queue.push(job);
    if (!this.running) void this.drain();
  }

  close(): void {
    this.controller?.abort();
    this.controller = undefined;
    for (const item of this.queue) item.done({ ok: false, currentEdits: [], previousEdits: [] });
    this.queue = [];
  }

  private emit(): void {
    this.onStatus(this.getState());
  }

  private async resolveModel(signal: AbortSignal): Promise<string> {
    if (this.config.model.trim()) return this.config.model.trim();
    if (this.activeModel) return this.activeModel;
    const models = await fetchAvailableModels(this.config.baseUrl, this.config.apiKey, signal);
    const first = pickDefaultModel(models);
    if (!first) throw new Error("本地服务未加载模型");
    this.activeModel = first;
    return first;
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (this.queue.length > 0 && this.config.enabled) {
        const job = this.queue.shift()!;
        await this.runJob(job);
      }
    } finally {
      this.running = false;
    }
  }

  private async runJob(job: ProofLlmCheckRequest): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = AbortSignal.any([controller.signal, timeout]);
    try {
      const model = await this.resolveModel(signal);
      const url = `${normalizeBaseUrl(this.config.baseUrl)}/chat/completions`;
      const expectedChars = job.current.length + (job.previous?.length ?? 0);
      // Leave headroom for reasoning models (e.g. Qwen4) whose server keeps thinking enabled;
      // non-thinking models still stop at EOS immediately after the short JSON object.
      const maxTokens = Math.min(2048, Math.max(1024, Math.ceil(expectedChars * 3) + 768));
      const response = await fetch(url, {
        method: "POST",
        headers: authHeaders(this.config.apiKey),
        signal,
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: maxTokens,
          stream: false,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            {
              role: "user",
              content: buildUserPrompt({
                context: job.context,
                previous: job.previous,
                current: job.current,
                hotwords: job.hotwords,
                background: job.background,
                knowledge: job.knowledge,
              }),
            },
          ],
        }),
      });
      if (!response.ok) {
        // Clear cached auto-detected model on 404/400 so next attempt re-queries /models.
        if (!this.config.model.trim() && (response.status === 400 || response.status === 404)) {
          this.activeModel = undefined;
        }
        throw new Error(`HTTP ${response.status}`);
      }
      const data = (await response.json()) as {
        choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; reasoning_content?: unknown } }>;
      };
      const choice = data?.choices?.[0];
      const content = choice?.message?.content;
      if (typeof content !== "string") throw new Error("模型返回为空");
      if (!content.trim() && choice?.finish_reason === "length") {
        throw new Error("模型思考过长导致输出被截断");
      }
      const parsed = parseLlmJson(content);
      if (!parsed) throw new Error("模型输出不是有效 JSON");

      const protectedCurrent = [
        ...job.hotwords,
        ...(job.knowledge ?? []).filter(m => m.exactHit && job.current.includes(m.term)).map(m => m.term),
      ];
      const protectedPrevious = job.previous
        ? [
            ...job.hotwords,
            ...(job.knowledge ?? []).filter(m => m.exactHit && job.previous!.includes(m.term)).map(m => m.term),
          ]
        : job.hotwords;
      const currentEdits = parsed.current
        ? extractSpanEdits(job.current, parsed.current, protectedCurrent)
        : [];
      const previousEdits = job.previous && parsed.previous
        ? extractSpanEdits(job.previous, parsed.previous, protectedPrevious)
        : [];

      if (this.status !== "ready" || this.detail !== undefined || this.activeModel !== model) {
        this.status = "ready";
        this.activeModel = model;
        this.detail = undefined;
        this.emit();
      }
      job.done({ ok: true, currentEdits, previousEdits });
    } catch (error) {
      if (controller.signal.aborted) {
        job.done({ ok: false, currentEdits: [], previousEdits: [] });
        return;
      }
      const detail = describeFetchError(error);
      if (this.status !== "error" || this.detail !== detail) {
        this.status = "error";
        this.detail = detail;
        this.emit();
      }
      job.done({ ok: false, currentEdits: [], previousEdits: [], detail });
    } finally {
      if (this.controller === controller) this.controller = undefined;
    }
  }
}
