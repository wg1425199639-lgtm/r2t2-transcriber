import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { DATA_DIR, MAX_PROMPT_CHARS } from "./config.js";

const hotwordsSchema = z.object({
  hotwords: z.array(z.string()),
  background: z.string(),
});

export type HotwordsData = z.infer<typeof hotwordsSchema>;

export class HotwordsStore {
  private data: HotwordsData = { hotwords: [], background: "" };

  constructor(private readonly path = join(DATA_DIR, "hotwords.json")) {}

  load(): HotwordsData {
    let contents: string | undefined;
    try {
      contents = readFileSync(this.path, "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }

    this.data = contents === undefined
      ? { hotwords: [], background: "" }
      : hotwordsSchema.parse(JSON.parse(contents));
    return this.get();
  }

  get(): HotwordsData {
    return { hotwords: [...this.data.hotwords], background: this.data.background };
  }

  set(data: HotwordsData): void {
    const next = {
      hotwords: [...new Set(data.hotwords.map((word) => word.trim()).filter(Boolean))],
      background: data.background,
    };

    const directory = dirname(this.path);
    mkdirSync(directory, { recursive: true });
    const temporaryPath = join(directory, `.hotwords-${randomUUID()}.tmp`);
    const fd = openSync(temporaryPath, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify(next) + "\n", "utf8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporaryPath, this.path);
    } catch (error) {
      try {
        unlinkSync(temporaryPath);
      } catch {
        // Preserve the write or rename error if cleanup also fails.
      }
      throw error;
    }

    this.data = next;
  }

  toPromptContext(recentTranscript?: string): string {
    const base = [...this.data.hotwords, this.data.background]
      .map((part) => part.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join(", ")
      .slice(0, MAX_PROMPT_CHARS)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trimEnd();
    return combinePromptContext(base, recentTranscript);
  }
}

const MAX_RECENT_CONTEXT_CHARS = 96;
const MIN_RECENT_CONTEXT_BUDGET = 12;

/**
 * Append a sanitized tail of recent spoken transcript into any remaining budget
 * under MAX_PROMPT_CHARS while keeping user hotwords/background strictly intact.
 */
export function combinePromptContext(basePrompt: string, recentTranscript?: string): string {
  const base = basePrompt
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_PROMPT_CHARS)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd();
  if (!recentTranscript) return base;
  const cleaned = recentTranscript.replace(/\s+/g, " ").trim();
  if (!cleaned) return base;

  const separator = base ? "; " : "";
  const remaining = MAX_PROMPT_CHARS - base.length - separator.length;
  if (remaining < MIN_RECENT_CONTEXT_BUDGET) return base;

  const limit = Math.min(remaining, MAX_RECENT_CONTEXT_CHARS);
  let tail = cleaned.length <= limit ? cleaned : cleaned.slice(-limit);
  // Avoid starting in the middle of a surrogate pair or a half-word after slicing from the right.
  tail = tail.replace(/^[\uDC00-\uDFFF]/, "");
  if (cleaned.length > limit) {
    const punctBreak = tail.search(/[，。！？；：,.!?;: ]/);
    if (punctBreak >= 0 && punctBreak < Math.floor(tail.length / 2)) {
      tail = tail.slice(punctBreak + 1).trimStart();
    }
  }
  return tail ? `${base}${separator}${tail}` : base;
}
