import { readFileSync } from "node:fs";
import { join } from "node:path";
import { InferenceSession, Tensor } from "onnxruntime-node";

export type Edit = { offset: number; from: string; to: string };
const han = /^[一-鿿]$/;
const sensitive = /[〇零一二两三四五六七八九十百千万亿兆点年月日时分秒元角吨米克倍成第负正增减涨跌上下多至少非不没未无别否禁止勿莫男女他她它的地得再在]/;
const fuzzy = (a: string, b: string) =>
  a.replace(/^([zcs])h/, "$1") === b.replace(/^([zcs])h/, "$1") ||
  a.replace(/([aei])ng$/, "$1n") === b.replace(/([aei])ng$/, "$1n") ||
  a.replace(/^n/, "l") === b.replace(/^n/, "l");

export function allowed(text: string, i: number, to: string, score: number,
  before: string[], after: string[], protectedWords: readonly string[]): boolean {
  const from = text[i];
  if (!from || from === to || !han.test(from) || !han.test(to) || sensitive.test(from + to)) return false;
  if (score < 0.97 || !Number.isFinite(score) || !before.some(a => a && after.some(b =>
    b && (a === b || (score >= 0.997 && fuzzy(a, b)))))) return false;
  if (/[a-z0-9０-９]/i.test((text[i-1] ?? "") + (text[i+1] ?? ""))) return false;
  const left = text.slice(0, i), right = text.slice(i+1);
  if (/[《“「【][^》”」】]*$/.test(left) || /^[^《“「【]*[》”」】]/.test(right)) return false;
  if (/(?:我是|我叫|名叫|欢迎|有请|记者|主持人|发言人|嘉宾|董事长|主任|部长|教授)[一-鿿]{0,3}$/.test(left) ||
      /^[一-鿿]{0,3}(?:先生|女士|同志|教授|老师|主席|主任|总监|局长|部长|书记|市长|公司|集团)/.test(right)) return false;
  for (const word of protectedWords) {
    if (!word) continue;
    const at = text.indexOf(word, Math.max(0, i - word.length + 1));
    if (at >= 0 && at <= i) return false;
    // Skip a partial hotword spanning the right edge of the current window.
    for (let start = Math.max(0, text.length - word.length + 1); start <= i; start++) {
      if (word.startsWith(text.slice(start))) return false;
    }
  }
  return true;
}

export async function loadProofModel(dir: string) {
  const lines = (name: string) => readFileSync(join(dir, name), "utf8").split(/\r?\n/).slice(0,-1);
  const vocab = lines("vocab.txt");
  const sounds = lines("pinyin.txt").map(line => line.split(","));
  if (vocab.length !== 21128 || sounds.length !== vocab.length) throw new Error("Wrong proof vocabulary");
  const ids = new Map(vocab.map((token, i) => [token, i]));
  const session = await InferenceSession.create(join(dir, "model.onnx"), {
    executionProviders: ["cpu"], intraOpNumThreads: 2, interOpNumThreads: 1, executionMode: "sequential",
  });
  return async (text: string, protectedWords: readonly string[], final: boolean): Promise<Edit[]> => {
    if (text.length > 80 || (text.match(/[一-鿿]/g)?.length ?? 0) < 5) return [];
    // One slot per UTF-16 unit, including unknowns. Offsets always refer to the raw text.
    const tokens = [101, ...text.split("").map(c => ids.get(c.toLowerCase()) ?? 100), 102];
    const n = tokens.length;
    const tensor = (data: BigInt64Array) => new Tensor("int64", data, [1, n]);
    const inputIds = tensor(BigInt64Array.from(tokens, BigInt));
    const attentionMask = tensor(new BigInt64Array(n).fill(1n));
    const tokenTypeIds = tensor(new BigInt64Array(n));
    let logits: Tensor | undefined;
    try {
      ({ logits } = await session.run({
        input_ids: inputIds,
        attention_mask: attentionMask,
        token_type_ids: tokenTypeIds,
      }));
      if (!logits || !(logits.data instanceof Float32Array) || logits.data.length !== n*vocab.length)
        throw new Error("Wrong proof model output");
      const edits: Edit[] = [];
      for (let i = 0; i < text.length; i++) {
        const from = text[i]!;
        if (!han.test(from) || sensitive.test(from) || (!final && i >= text.length-2 && !/[。！？；]/.test(text.slice(i+1)))) continue;
        const row = logits.data.subarray((i+1)*vocab.length, (i+2)*vocab.length);
        const src = tokens[i+1]!;
        let top = src;
        let topVal = row[src]!;
        for (let k = 0; k < row.length; k++) {
          const val = row[k]!;
          if (val > topVal) { topVal = val; top = k; }
        }
        if (top === src) continue;
        const to = vocab[top]!;
        if (!han.test(to) || sensitive.test(to)) continue;
        const before = sounds[src]!;
        const after = sounds[top]!;
        if (!before.some(a => a && after.some(b => b && (a === b || fuzzy(a, b))))) continue;
        let sum = 0;
        for (let k = 0; k < row.length; k++) sum += Math.exp(row[k]! - topVal);
        if (allowed(text, i, to, 1/sum, before, after, protectedWords))
          edits.push({ offset: i, from, to });
      }
      return edits;
    } finally {
      logits?.dispose();
      inputIds.dispose();
      attentionMask.dispose();
      tokenTypeIds.dispose();
    }
  };
}
