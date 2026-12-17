import { constants } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";

const maxFile = 24 * 1024 * 1024;
const maxChars = 180_000;
const span = 240;
const anchor = 6;
const wideSpan = 3000;
const wideAnchor = 8;
const maxWideResyncs = 20;
const skippedPlaceholders = new Set([
  "（未检测到语音，请按需核听）",
  "（未识别出文字，请按需核听）",
]);

async function readBounded(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxFile) throw new Error("对照稿类型或长度超出范围");
    const buf = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await file.read(buf, offset, buf.length - offset, offset);
      if (!bytesRead) throw new Error("对照稿已被截断");
      offset += bytesRead;
    }
    return buf.toString();
  } finally { await file.close(); }
}

function clean(text: string): string {
  // Keep decimal points and units, ignore ordinary punctuation.
  return text.normalize("NFKC").replace(/(?<!\d)\.|\.(?!\d)/gu, "")
    .replace(/[^\p{L}\p{N}.%‰℃¥+\-]/gu, "");
}

// Find a short matching phrase to resume after a substitution or omission.
// Bound lookahead so an interrupted live log cannot trigger quadratic work.
function resume(a: string, b: string, i: number, j: number, maxSpan = span, minAnchor = anchor): [number, number] | undefined {
  const seen = new Map<string, number>();
  for (let x = i; x <= Math.min(i + maxSpan, a.length - minAnchor); x++) {
    const key = a.slice(x, x + minAnchor);
    if (!seen.has(key)) seen.set(key, x);
  }
  let best: [number, number] | undefined;
  let cost = Infinity;
  for (let y = j; y <= Math.min(j + maxSpan, b.length - minAnchor); y++) {
    const x = seen.get(b.slice(y, y + minAnchor));
    if (x === undefined || x - i + y - j >= cost) continue;
    best = [x, y];
    cost = x - i + y - j;
    if (cost === 1) break;
  }
  return best;
}

function excerpt(text: string, start: number, end: number): string {
  const middle = end - start > 70 ? text.slice(start, start + 68) + "…" : text.slice(start, end);
  return text.slice(Math.max(0, start - 10), start) + "【" + middle + "】" + text.slice(end, end + 10);
}

export function compare(live: string, timeline: string): string[] {
  const a = clean(live);
  const stamps: string[] = [];
  let b = "";
  for (const line of timeline.split("\n")) {
    const match = /^(\[[^\]]+\]) (.*)$/.exec(line);
    if (!match || skippedPlaceholders.has(match[2]!)) continue;
    const part = clean(match[2]!);
    if (b.length + part.length > maxChars) throw new Error("补转稿过长");
    b += part;
    for (let k = 0; k < part.length; k++) stamps.push(match[1]!);
  }
  if (!a || !b || a.length > maxChars) throw new Error("缺少可对照的文字或稿件过长");
  const changes: string[] = [];
  let i = 0, j = 0, wideResyncs = 0;
  while (i < a.length || j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    let match = resume(a, b, i, j);
    if (!match && wideResyncs < maxWideResyncs) {
      wideResyncs++;
      match = resume(a, b, i, j, wideSpan, wideAnchor);
    }
    const [x, y] = match ?? [a.length, b.length];
    const time = stamps[j] ?? stamps.at(-1);
    changes.push(`${time}\n现场  ${excerpt(a, i, x)}\n补转  ${excerpt(b, j, y)}`);
    if (!match && (x - i > span || y - j > span)) {
      changes.push("后续两稿无法可靠对齐，请从上述时间段起对照原录音。");
      break;
    }
    i = x; j = y;
  }
  return changes;
}

export async function writeReview(pcm: string, timeline: string, dir: string): Promise<void> {
  if (!pcm.endsWith(".pcm")) return;
  const data = await readBounded(pcm.slice(0, -4) + ".jsonl");
  const parts = new Map<number, string>();
  for (const line of data.split("\n")) {
    if (!line.trim()) continue;
    try {
      const event: unknown = JSON.parse(line);
      if (event && typeof event === "object" && "type" in event && event.type === "transcript.delta"
        && "text" in event && typeof event.text === "string") {
        const id = "segmentId" in event && typeof event.segmentId === "number" ? event.segmentId : -1;
        parts.set(id, ("repair" in event && event.repair ? "" : parts.get(id) ?? "") + event.text);
      }
    } catch { /* A crash may leave a partial line. */ }
  }
  const changes = compare([...parts.values()].join(""), await readBounded(timeline));
  const title = "【】标出两稿差异，时间为补转分段范围。已忽略大部分标点。两稿均可能有误，请核听原录音。";
  await writeFile(join(dir, "两稿核对.txt"), [title, ...(changes.length ? changes : ["未发现文字差异。"])].join("\n\n") + "\n");
}
