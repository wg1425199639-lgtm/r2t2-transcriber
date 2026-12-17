export type Phase = "host" | "statement" | "question" | "answer";
export type Mode = Phase | "auto";
const compact = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

export class Meeting {
  phase: Phase = "host";
  private previous = "";

  observe(text: string) {
    const line = compact(text);
    if (!line) return;
    this.previous = line.slice(-160);
    if (/请继续提问|开始提问|进入.{0,6}提问|有请.{0,16}(记者|先生|女士)|请.{0,8}记者提问/.test(line)
      && !/先生介绍|女士介绍/.test(line)) this.phase = "question";
    else if (/感谢.{0,6}提问|这个问题.{0,4}回答/.test(line)) this.phase = "answer";
    else if (/请.{0,14}(介绍|发布)|各位媒体|新闻界的朋友/.test(line)) this.phase = "statement";
    else if (this.phase === "question" && /谢谢(大家)?$/.test(line)) this.phase = "answer";
    else if (/回答.{0,8}谢谢|介绍到这里|发布会到此|欢迎出席/.test(line)) this.phase = "host";
    else if (/记者提问|我想请问/.test(line)) this.phase = "question";
  }

  plan(mode: Mode, words: string[], background: string, draft: string[] = []) {
    const phase = mode === "auto" ? this.phase : mode;
    const context: string[] = [];
    if (phase !== "question") {
      const recent = this.previous;
      const scores = new Map<string, number>();
      for (const word of [...words, ...draft]) {
        if (word.length < 2 || word.length > 14 || /[,，\r\n]/.test(word)) continue;
        const key = compact(word);
        if (key.length < 2) continue;
        let hits = 0;
        for (let i = 1; i < key.length; i++) if (recent.includes(key.slice(i - 1, i + 1))) hits++;
        const name = phase === "host" && /^[一-鿿]{3}$/.test(word) && !recent.includes(key);
        if (!hits && !name) continue;
        scores.set(word, hits * 3 + Number(background.includes(word)) + Number(name));
      }
      for (const [word] of [...scores].sort((a, b) => b[1] - a[1])) {
        if (context.some(w => w.includes(word) || word.includes(w))) continue;
        if ([...context, word].join(", ").length <= 24) context.push(word);
        if (context.length >= 3) break;
      }
    }
    return { phase, context: context.join(", ") };
  }
}

// Compare ordered neighbours, not isolated legitimate proper nouns.
export function anomaly(text: string, prompt: string): string | undefined {
  const value = compact(text);
  const terms = prompt.split(/[,，、]/).map(compact).filter(Boolean);
  for (let i = 1; i < terms.length; i++) {
    const pair = terms[i - 1]! + terms[i]!;
    const triple = i >= 2 ? terms[i - 2]! + pair : "";
    if ((pair.length >= 6 && value.includes(pair)) || (triple.length >= 6 && value.includes(triple))) return "连续复述提示词";
  }
  if (terms.some(term => term.length > 20 && value.includes(term.slice(-18)))) return "复述背景";
  if (/(.{4,20})\1{3}/u.test(value)) return "异常循环";
  return undefined;
}

export class LiveGuard {
  raw = "";
  sent = "";
  reason?: string;
  constructor(readonly context: string) {}

  push(delta: string, final = false): string {
    this.raw += delta;
    this.reason ??= anomaly(this.raw, this.context);
    if (this.reason) return "";
    const pending = this.raw.slice(this.sent.length);
    const prefix = compact(pending);
    if (!final && prefix && this.context && compact(this.context).startsWith(prefix)
      && prefix.length < 8) return "";
    this.sent = this.raw;
    return pending;
  }
}

// One slot: the caller must finish the original stream before opening this one.
export async function retryPlain(adapter: import("./asr/adapter.js").AsrAdapter,
  frames: Buffer[], chunkMs: 160 | 320, timeoutMs: number): Promise<string> {
  const session = await adapter.openSession({ language: "Chinese", chunkMs, context: "" });
  let result = "";
  let failure: Error | undefined;
  session.onDelta(text => { result += text; });
  session.onError(error => { failure = error; });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      (async () => {
        for (const frame of frames) {
          if (failure) throw failure;
          await session.pushAudio(frame);
        }
        await session.finish();
        if (failure) throw failure;
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("无提示重试超时")), timeoutMs);
      }),
    ]);
    return result.trim();
  } catch (error) {
    session.abort();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
