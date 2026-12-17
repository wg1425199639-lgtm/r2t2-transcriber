import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { DATA_DIR, VAD_MODEL_PATH } from "./config.js";

const HAN_CHAR = /^[一-鿿]$/;
const HAN_SPAN = /[一-鿿]{2,}/g;
const ALNUM_TOKEN = /[A-Za-z0-9][A-Za-z0-9.+-]{1,15}/g;
const MAX_READINGS_PER_CHAR = 3;
const DEFAULT_MAX_RESULTS = 12;
const HARD_MAX_RESULTS = 15;
const DEFAULT_MAX_HINT_CHARS = 240;

const PERSON_CATEGORY_RE = /领导|负责人|人名|官员|嘉宾/;
const ADJACENT_TITLE_BEFORE_RE = /(?:总书记|国家主席|副总理|总理|国务委员|委员长|副主席|主席|省委书记|市委书记|区委书记|县委书记|党委书记|党组书记|书记|代省长|副省长|省长|代市长|副市长|市长|区长|县长|副部长|部长|副主任|主任|副局长|局长|副行长|行长|副院长|院长|检察长|副署长|署长|董事长|总经理|总裁|教授|院士|同志|代表|常委|委员|先生|女士)$/;
const ADJACENT_TITLE_AFTER_RE = /^(?:总书记|主席|总理|副总理|国务委员|委员长|书记|省长|代省长|市长|区长|县长|部长|主任|局长|行长|院长|检察长|署长|同志|先生|女士|教授|院士|董事长|总经理|指出|强调|主持|出席|讲话|致辞|调研|考察|会见|接见|批示|指示|部署|要求|表示)/;
const CONTEXT_CUE_RE = /总书记|主席|总理|副总理|国务委员|委员长|书记|省长|市长|区长|县长|部长|主任|局长|行长|院长|检察长|署长|同志|代表|常委|委员|领导|中央|国务院|省委|市委|党委|政府|部委|人大|政协|发改|财政|商务|工信|央行|证监会|公安|司法|民政|住建|交通|水利|农业|文旅|卫健|应急|审计|国资|税务|医保|海关|能源|网信|纪检|监委|法院|检察院|两会|全会|会议|报告|讲话|指出|强调|主持|出席|调研|考察|会见|接见|批示|指示|部署|汇报/;

// Common everyday 2-char Chinese words that phonetically collide with 2-char leader/place names.
// When matched WITHOUT an adjacent title, these are never promoted as name-correction candidates.
const COMMON_TWO_CHAR_STOPLIST = new Set([
  "无情", "无穷", "五清", "包干", "财气", "才气", "采取", "张弓", "长工",
  "盈利", "引力", "引流", "引用", "应有", "英勇", "英雄", "拥有", "应用",
  "林木", "林务", "领悟", "服务", "房屋", "防护", "防御", "分飞", "纷飞",
  "成功", "成果", "陈旧", "政绩", "战略", "照明", "找人", "真假", "正气",
  "懂事", "东军", "红军", "后开", "厉害", "礼貌", "理由", "理性", "理想",
  "利益", "领域", "论文", "罗列", "逻辑", "明确", "明白", "民政", "民主",
  "民族", "人民", "人群", "任务", "认识", "认为", "任何", "人员", "发挥",
  "往事", "往后", "刚好", "正好", "合力", "合理", "和平", "合同", "合作",
  "和气", "合龙", "力量", "力气", "利息", "离去", "离奇", "历来", "历程",
  "立体", "唯一", "文艺", "会议", "回忆", "建议", "容易", "愿意", "注意",
  "满意", "意义", "意见", "意识", "议题", "一起", "一直", "一定", "一般",
  "一样", "一切", "一贯", "历史", "联系", "陆续", "流向", "留位", "六位",
  "陆军", "照龙", "找拢", "着落", "找个", "这个", "那个", "我们", "你们",
  "他们", "可以", "需要", "已经", "现在", "目前", "工作", "发展", "问题",
  "情况", "方面", "通过", "加强", "推进", "坚持", "不断", "全面", "深入",
  "持续", "切实", "有效", "重要", "主要", "基本", "具体", "实际", "积极",
  "主动", "充分", "明显", "突出", "严格", "及时", "准确", "正确", "安全",
  "可靠", "稳定", "长期", "短期", "近期", "当前", "未来", "今年", "明年",
  "去年", "今天", "明天", "昨天", "比较", "分析", "研究", "讨论", "检查",
  "评估", "考核", "审核", "审批", "决定", "确定", "规定", "制定", "发布",
  "公布", "召开", "举行", "参加", "介绍", "说明", "解释", "回答", "提出",
  "帮助", "支持", "鼓励", "推广", "落地", "完成", "结束", "开始", "启动",
  "开展", "实施", "进行", "运行", "增长", "增加", "减少", "下降", "降低",
  "扩大", "缩小", "加快", "提高", "提升", "优化", "完善", "健全",
]);

const DRAFT_STOP_PREFIX = /^(?:我们|你们|他们|这个|那个|这些|那些|以及|因为|所以|但是|而且|如果|虽然|可以|能够|需要|必须|应当|应该|已经|正在|目前|当前|现在|今天|今年|明年|去年|大家|各位|关于|对于|针对|根据|按照|通过|结合|围绕|进一步|全面|深入|持续|扎实|切实|认真|不断|加快|加强|加大|推动|推进|促进|提升|提高|完善|健全|优化|深化|落实|贯彻|坚持|确保|实现|努力|积极|主动|统筹|协同|着力|大力|更加|非常|特别|十分|比较|相对|一定|一些|一种|一个|各项|有关|相关|主要|重要|重点|重大)/;
const DRAFT_STOP_SUFFIX = /(?:的话|的时候|方面|情况|问题|工作|发展|建设|推进|推动|促进|提升|提高|加强|落实|贯彻|实施|开展|进行|完成|实现|确保|坚持|不断|持续|深入|全面|更加|非常|特别|可以|需要|应该|必须|已经|正在|以及|或者|但是|因为|所以|如果|虽然|时候|过程|阶段|水平|能力|作用|意义|效果|成果|成效|经验|办法|措施|要求|原则|方向|目标|任务|基础|条件|环境|背景|趋势|形势|格局|大家|各位|同志们|朋友们)$/;

const knowledgeEntrySchema = z.object({
  term: z.string().trim().min(2).max(32),
  category: z.string().trim().min(1).max(24).default("通用"),
  desc: z.string().trim().max(80).optional(),
  aliases: z.array(z.string().trim().min(1).max(32)).max(16).optional(),
  confusions: z.array(z.string().trim().min(2).max(32)).max(16).optional(),
  priority: z.number().min(0).max(20).optional(),
});

export const knowledgeFileSchema = z.object({
  version: z.number().int().positive().default(1),
  category: z.string().trim().min(1).max(40).optional(),
  updatedAt: z.string().trim().max(32).optional(),
  source: z.string().trim().max(200).optional(),
  entries: z.array(knowledgeEntrySchema),
});

export type KnowledgeEntry = z.infer<typeof knowledgeEntrySchema>;

export interface KnowledgeMatch {
  term: string;
  category: string;
  desc?: string;
  score: number;
  matchedSpan: string;
  exactHit: boolean;
  source: "kb" | "draft";
}

export interface KnowledgeFileSummary {
  name: string;
  entries: number;
  updatedAt?: string;
}

export interface KnowledgeStatus {
  ready: boolean;
  totalEntries: number;
  draftEntries: number;
  draftFilename?: string;
  files: KnowledgeFileSummary[];
  dir: string;
  pinyinReady: boolean;
  error?: string;
}

export function toFuzzyPinyin(py: string): string {
  return py
    .trim()
    .toLowerCase()
    .replace(/^([zcs])h/, "$1")
    .replace(/([aei])ng$/, "$1n")
    .replace(/^n/, "l")
    .replace(/^fo$/, "huo")
    .replace(/^f/, "h");
}

function extractHan(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) out += text[i];
  }
  return out;
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

interface CharPhonetics {
  exactIds: readonly number[];
  fuzzyIds: readonly number[];
  exact0: number;
  fuzzy0: number;
}

const EMPTY_PHONETICS: CharPhonetics = { exactIds: [], fuzzyIds: [], exact0: -1, fuzzy0: -1 };

function scorePhonetics(aCode: number, aPh: CharPhonetics, bCode: number, bPh: CharPhonetics): number {
  if (aCode === bCode) return 1.05;
  if (aPh.exact0 < 0 || bPh.exact0 < 0) return 0;
  // Fast path for single-reading characters (majority of Han chars).
  if (aPh.exactIds.length === 1 && bPh.exactIds.length === 1) {
    if (aPh.exact0 === bPh.exact0) return 0.95;
    if (aPh.fuzzy0 === bPh.fuzzy0) return 0.78;
    return 0;
  }
  for (let i = 0; i < aPh.exactIds.length; i++) {
    const id = aPh.exactIds[i]!;
    for (let j = 0; j < bPh.exactIds.length; j++) {
      if (id === bPh.exactIds[j]) return 0.95;
    }
  }
  for (let i = 0; i < aPh.fuzzyIds.length; i++) {
    const id = aPh.fuzzyIds[i]!;
    for (let j = 0; j < bPh.fuzzyIds.length; j++) {
      if (id === bPh.fuzzyIds[j]) return 0.78;
    }
  }
  return 0;
}

export class PinyinLexicon {
  private readonly exactMap = new Map<string, string[]>();
  private readonly fuzzyMap = new Map<string, string[]>();
  private readonly exactIdPool = new Map<string, number>();
  private readonly fuzzyIdPool = new Map<string, number>();
  private readonly codePhonetics = new Map<number, CharPhonetics>();

  get size(): number {
    return this.exactMap.size;
  }

  private internExact(py: string): number {
    let id = this.exactIdPool.get(py);
    if (id === undefined) {
      id = this.exactIdPool.size;
      this.exactIdPool.set(py, id);
    }
    return id;
  }

  private internFuzzy(py: string): number {
    let id = this.fuzzyIdPool.get(py);
    if (id === undefined) {
      id = this.fuzzyIdPool.size;
      this.fuzzyIdPool.set(py, id);
    }
    return id;
  }

  private register(ch: string, readings: readonly string[]): void {
    const exact = uniqueStrings(readings.map(r => r.trim().toLowerCase()).filter(Boolean))
      .slice(0, MAX_READINGS_PER_CHAR);
    if (!exact.length) return;
    const fuzzy = uniqueStrings(exact.map(toFuzzyPinyin));
    this.exactMap.set(ch, exact);
    this.fuzzyMap.set(ch, fuzzy);
    const exactIds = exact.map(py => this.internExact(py));
    const fuzzyIds = fuzzy.map(py => this.internFuzzy(py));
    this.codePhonetics.set(ch.charCodeAt(0), {
      exactIds,
      fuzzyIds,
      exact0: exactIds[0]!,
      fuzzy0: fuzzyIds[0]!,
    });
  }

  static fromProofDir(proofDir: string): PinyinLexicon {
    const vocabPath = join(proofDir, "vocab.txt");
    const pinyinPath = join(proofDir, "pinyin.txt");
    const lexicon = new PinyinLexicon();
    if (!existsSync(vocabPath) || !existsSync(pinyinPath)) return lexicon;
    const vocab = readFileSync(vocabPath, "utf8").split(/\r?\n/);
    const sounds = readFileSync(pinyinPath, "utf8").split(/\r?\n/);
    const count = Math.min(vocab.length, sounds.length);
    for (let i = 0; i < count; i++) {
      const ch = vocab[i];
      const pyLine = sounds[i];
      if (!ch || ch.length !== 1 || !HAN_CHAR.test(ch) || !pyLine) continue;
      lexicon.register(ch, pyLine.split(","));
    }
    return lexicon;
  }

  static fromPairs(pairs: ReadonlyArray<readonly [string, readonly string[]]>): PinyinLexicon {
    const lexicon = new PinyinLexicon();
    for (const [ch, readings] of pairs) {
      lexicon.register(ch, readings);
    }
    return lexicon;
  }

  exact(ch: string): readonly string[] {
    return this.exactMap.get(ch) ?? [];
  }

  fuzzy(ch: string): readonly string[] {
    return this.fuzzyMap.get(ch) ?? [];
  }

  phoneticsByCode(code: number): CharPhonetics {
    return this.codePhonetics.get(code) ?? EMPTY_PHONETICS;
  }

  charScore(a: string, b: string): number {
    const ca = a.charCodeAt(0);
    const cb = b.charCodeAt(0);
    return scorePhonetics(ca, this.phoneticsByCode(ca), cb, this.phoneticsByCode(cb));
  }
}

interface IndexedForm {
  raw: string;
  han: string;
  codes: Uint16Array;
  phonetics: CharPhonetics[];
  kind: "term" | "alias" | "confusion";
}

interface IndexedEntry {
  id: number;
  entry: KnowledgeEntry;
  source: "kb" | "draft";
  isPerson: boolean;
  forms: IndexedForm[];
  alnumTokens: string[];
}

interface PreparedQuery {
  text: string;
  han: string;
  codes: Uint16Array;
  phonetics: CharPhonetics[];
  weight: number;
  isCurrent: boolean;
}

export function extractDraftTerms(content: string, maxTerms = 250): KnowledgeEntry[] {
  const counts = new Map<string, number>();
  const quoted = new Set<string>();
  const addCandidate = (raw: string, boost = 1, isQuoted = false) => {
    const term = raw.trim().replace(/\s+/g, "");
    if (term.length < 2 || term.length > 14) return;
    if (!/[一-鿿]/.test(term)) return;
    if (COMMON_TWO_CHAR_STOPLIST.has(term)) return;
    if (term.length <= 4 && (DRAFT_STOP_PREFIX.test(term) || DRAFT_STOP_SUFFIX.test(term))) return;
    counts.set(term, (counts.get(term) ?? 0) + boost);
    if (isQuoted) quoted.add(term);
  };

  // 1. Terms explicitly highlighted in quotes/brackets.
  for (const match of content.matchAll(/[《“「【]([^》”」】\r\n]{2,14})[》”」】]/g)) {
    const inner = match[1]?.trim();
    if (inner && /^[一-鿿A-Za-z0-9+·\-]+$/.test(inner)) addCandidate(inner, 4, true);
  }

  // 2. Person names adjacent to titles.
  for (const match of content.matchAll(/(?:书记|省长|市长|区长|县长|部长|主任|局长|行长|院长|检察长|署长|主席|总理|副总理|董事长|总经理|总裁|教授|院士)([一-鿿]{2,3})/g)) {
    const name = match[1];
    if (name && !COMMON_TWO_CHAR_STOPLIST.has(name) && !DRAFT_STOP_PREFIX.test(name)) {
      addCandidate(name, 5, true);
    }
  }
  for (const match of content.matchAll(/([一-鿿]{2,3})(?:同志|书记|省长|市长|区长|县长|部长|主任|局长|行长|院长|检察长|署长|主席|教授|院士|董事长|总经理)/g)) {
    const name = match[1];
    if (name && !COMMON_TWO_CHAR_STOPLIST.has(name) && !DRAFT_STOP_PREFIX.test(name)) {
      addCandidate(name, 5, true);
    }
  }

  // 3. Domain / organization / district / policy phrases by suffix.
  const suffixRe = /([一-鿿]{2,10}(?:委员会|管理局|管委会|合作区|示范区|试验区|自贸区|高新区|经开区|科学城|研究院|研究所|交易所|联合会|办公室|工作部|有限公司|股份有限公司|集团|银行|基金|学院|大学|医院|新区|片区|园区|中心|基地|平台|经济|产业|规划|方案|行动|工程|机制|模式|系统|战略|政策|会议|论坛|大赛|省|市|区|县|厅|局|委|部|署|院))/g;
  for (const match of content.matchAll(suffixRe)) {
    const phrase = match[1];
    if (!phrase) continue;
    const cleaned = phrase.replace(DRAFT_STOP_PREFIX, "");
    if (cleaned.length >= 2 && cleaned.length <= 12) addCandidate(cleaned, 2);
  }

  // 4. Repeated Han n-grams (3-6 chars appearing >= 2 times) for conference-specific jargon.
  const ngramCounts = new Map<string, number>();
  for (const span of content.matchAll(HAN_SPAN)) {
    const text = span[0];
    const maxLen = Math.min(6, text.length);
    for (let len = 3; len <= maxLen; len++) {
      for (let i = 0; i <= text.length - len; i++) {
        const sub = text.slice(i, i + len);
        if (DRAFT_STOP_PREFIX.test(sub) || DRAFT_STOP_SUFFIX.test(sub)) continue;
        ngramCounts.set(sub, (ngramCounts.get(sub) ?? 0) + 1);
      }
    }
  }
  for (const [sub, count] of ngramCounts) {
    if (count >= 2) addCandidate(sub, count);
  }

  const ranked = [...counts.entries()]
    .filter(([term, score]) => quoted.has(term) || score >= 2)
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);

  const selected: KnowledgeEntry[] = [];
  const chosenTerms: string[] = [];
  for (const [term] of ranked) {
    if (selected.length >= maxTerms) break;
    if (!quoted.has(term) && chosenTerms.some(longer => longer.length > term.length && longer.includes(term))) {
      continue;
    }
    chosenTerms.push(term);
    selected.push({
      term,
      category: "发言稿临时词",
      priority: quoted.has(term) ? 11 : 9,
    });
  }
  return selected;
}

export function formatKnowledgeHint(
  matches: readonly KnowledgeMatch[],
  maxChars = DEFAULT_MAX_HINT_CHARS,
): string {
  if (!matches.length) return "";
  const header = "参考专名与政策词库（仅在原文明显同音/近音误听且符合语境时采用，严禁将正常常用词误改成人名或地名）：";
  const items: string[] = [];
  let used = header.length;
  for (const match of matches.slice(0, HARD_MAX_RESULTS)) {
    const shortDesc = match.desc ? match.desc.trim().slice(0, 16) : "";
    const formatted = shortDesc ? `${match.term}（${shortDesc}）` : match.term;
    const sep = items.length ? 1 : 0;
    if (items.length > 0 && used + sep + formatted.length > maxChars) break;
    items.push(formatted);
    used += sep + formatted.length;
  }
  if (!items.length) return "";
  return `${header}${items.join("；")}`;
}

export function defaultProofDir(): string {
  return process.env.PROOF_DIR || join(dirname(VAD_MODEL_PATH), "proof");
}

function bigramKey(leftFuzzyId: number, rightFuzzyId: number): number {
  return (leftFuzzyId << 12) | rightFuzzyId;
}

export class KnowledgeStore {
  private lexicon: PinyinLexicon;
  private kbEntries: KnowledgeEntry[] = [];
  private draftText = "";
  private draftEntries: KnowledgeEntry[] = [];
  private draftFilename?: string;
  private files: KnowledgeFileSummary[] = [];
  private error?: string;
  private indexed: IndexedEntry[] = [];
  private bigramIndex = new Map<number, number[]>();
  private literalBigramIndex = new Map<string, number[]>();
  private confusionPrefixIndex = new Map<string, Array<{ conf: string; id: number }>>();
  private alnumIndex = new Map<string, number[]>();

  constructor(
    private readonly dir = join(DATA_DIR, "knowledge"),
    private readonly proofDir = defaultProofDir(),
    lexicon?: PinyinLexicon,
  ) {
    this.lexicon = lexicon ?? new PinyinLexicon();
  }

  load(): KnowledgeStatus {
    if (this.lexicon.size === 0) {
      this.lexicon = PinyinLexicon.fromProofDir(this.proofDir);
    }
    const files: KnowledgeFileSummary[] = [];
    const merged = new Map<string, KnowledgeEntry>();
    const errors: string[] = [];

    if (existsSync(this.dir)) {
      const names = readdirSync(this.dir)
        .filter(name => name.endsWith(".json") && !name.startsWith("."))
        .sort();
      for (const name of names) {
        const fullPath = join(this.dir, name);
        try {
          const parsed = knowledgeFileSchema.parse(JSON.parse(readFileSync(fullPath, "utf8")));
          files.push({
            name,
            entries: parsed.entries.length,
            ...(parsed.updatedAt ? { updatedAt: parsed.updatedAt } : {}),
          });
          for (const entry of parsed.entries) {
            const existing = merged.get(entry.term);
            if (!existing || (entry.priority ?? 5) >= (existing.priority ?? 5)) {
              merged.set(entry.term, entry);
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${name}: ${msg.slice(0, 120)}`);
        }
      }
    }

    this.kbEntries = [...merged.values()];
    this.files = files;
    this.error = errors.length ? errors.join("; ") : undefined;
    this.rebuildIndex();
    return this.getStatus();
  }

  setEntriesForTest(entries: readonly KnowledgeEntry[]): void {
    this.kbEntries = [...entries];
    this.files = [{ name: "memory.json", entries: entries.length }];
    this.error = undefined;
    this.rebuildIndex();
  }

  importDraft(filename: string, content: string): KnowledgeStatus {
    this.draftFilename = filename.trim().slice(0, 200);
    this.draftText = content.replace(/[，。！？、：；“”\s]/gu, "");
    this.draftEntries = extractDraftTerms(content);
    this.rebuildIndex();
    return this.getStatus();
  }

  draftTerms(): string[] {
    return this.draftEntries.filter(entry => entry.priority === 11).map(entry => entry.term);
  }

  nameSuggestions(text: string, names: readonly string[]) {
    const edits: Array<{ offset: number; from: string; to: string }> = [];
    if (!this.lexicon.size || !names.length) return edits;
    for (const match of text.matchAll(/([一-鿿]{3})(?=先生|女士)/gu)) {
      const from = match[1]!;
      if (names.includes(from) || names.includes(from.slice(1))) continue;
      const candidates = names.filter(word => {
        if (word.length !== 3 || word[0] !== from[0]) return false;
        const a = this.lexicon.charScore(word[1]!, from[1]!);
        const b = this.lexicon.charScore(word[2]!, from[2]!);
        return Math.min(a, b) >= 0.78 && Math.max(a, b) >= 0.95;
      });
      if (candidates.length === 1) edits.push({ offset: match.index!, from, to: candidates[0]! });
    }
    return edits;
  }

  draftCorrections(text: string) {
    const edits: Array<{ offset: number; from: string; to: string }> = [];
    if (!this.draftText || !this.lexicon.size) return edits;
    const chars = [...text.matchAll(/[一-鿿]/gu)];
    for (let i = 3; i + 3 < chars.length; i++) {
      const group = chars.slice(i - 3, i + 4);
      if (group[6]!.index! - group[0]!.index! > 8) continue;
      const span = group.map(c => c[0]).join("");
      if (this.draftText.includes(span)) continue;
      const left = span.slice(0, 3), right = span.slice(4);
      const candidates = new Set<string>();
      for (let j = this.draftText.indexOf(left); j >= 0; j = this.draftText.indexOf(left, j + 1)) {
        if (this.draftText.startsWith(right, j + 4)) candidates.add(this.draftText[j + 3]!);
        if (candidates.size > 1) break;
      }
      const from = span[3]!, to = [...candidates][0];
      if (candidates.size === 1 && to && this.lexicon.charScore(from, to) >= 0.95
        && !/[零〇一二三四五六七八九十百千万亿两]/.test(from + to)) {
        // A single inconsistent spelling in the draft must not overrule repeated usage.
        const count = (pair: string) => this.draftText.split(pair).length - 1;
        if (count(from + right[0]) > count(to + right[0])
          || count(left[2] + from) > count(left[2] + to)) continue;
        edits.push({ offset: chars[i]!.index!, from, to });
      }
    }
    return edits;
  }

  clearDraft(): KnowledgeStatus {
    this.draftText = "";
    this.draftFilename = undefined;
    this.draftEntries = [];
    this.rebuildIndex();
    return this.getStatus();
  }

  getStatus(): KnowledgeStatus {
    return {
      ready: this.indexed.length > 0,
      totalEntries: this.kbEntries.length,
      draftEntries: this.draftEntries.length,
      ...(this.draftFilename ? { draftFilename: this.draftFilename } : {}),
      files: this.files.map(f => ({ ...f })),
      dir: this.dir,
      pinyinReady: this.lexicon.size > 0,
      ...(this.error ? { error: this.error } : {}),
    };
  }

  private encodeHan(han: string): { codes: Uint16Array; phonetics: CharPhonetics[] } {
    const len = han.length;
    const codes = new Uint16Array(len);
    const phonetics = new Array<CharPhonetics>(len);
    for (let i = 0; i < len; i++) {
      const code = han.charCodeAt(i);
      codes[i] = code;
      phonetics[i] = this.lexicon.phoneticsByCode(code);
    }
    return { codes, phonetics };
  }

  private rebuildIndex(): void {
    this.indexed = [];
    this.bigramIndex = new Map();
    this.literalBigramIndex = new Map();
    this.confusionPrefixIndex = new Map();
    this.alnumIndex = new Map();

    const seenTerms = new Set<string>();
    const add = (entry: KnowledgeEntry, source: "kb" | "draft") => {
      if (seenTerms.has(entry.term)) return;
      seenTerms.add(entry.term);
      const id = this.indexed.length;
      const forms: IndexedForm[] = [];
      const pushForm = (raw: string, kind: IndexedForm["kind"]) => {
        const han = extractHan(raw);
        if (han.length >= 2) {
          const { codes, phonetics } = this.encodeHan(han);
          forms.push({ raw, han, codes, phonetics, kind });
        }
      };
      pushForm(entry.term, "term");
      for (const alias of entry.aliases ?? []) pushForm(alias, "alias");
      for (const conf of entry.confusions ?? []) {
        // Confusions are indexed by 2-char prefix for O(Q) literal lookup;
        // term + aliases already cover phonetic matching so we avoid duplicating work in bestWindowMatch.
        const prefix = conf.slice(0, 2);
        if (prefix.length === 2) {
          const bucket = this.confusionPrefixIndex.get(prefix);
          if (bucket) bucket.push({ conf, id });
          else this.confusionPrefixIndex.set(prefix, [{ conf, id }]);
        }
      }

      const alnumTokens = uniqueStrings(
        [entry.term, ...(entry.aliases ?? []), ...(entry.confusions ?? [])]
          .flatMap(s => s.match(ALNUM_TOKEN) ?? [])
          .map(t => t.toLowerCase()),
      );
      for (const tok of alnumTokens) {
        const bucket = this.alnumIndex.get(tok);
        if (bucket) bucket.push(id);
        else this.alnumIndex.set(tok, [id]);
      }

      const item: IndexedEntry = {
        id,
        entry,
        source,
        isPerson: PERSON_CATEGORY_RE.test(entry.category),
        forms,
        alnumTokens,
      };
      this.indexed.push(item);

      const seenNumeric = new Set<number>();
      const seenLiteral = new Set<string>();
      for (const form of forms) {
        const len = form.han.length;
        for (let i = 0; i < len - 1; i++) {
          const left = form.phonetics[i]!.fuzzyIds;
          const right = form.phonetics[i + 1]!.fuzzyIds;
          if (left.length > 0 && right.length > 0) {
            for (let a = 0; a < left.length; a++) {
              for (let b = 0; b < right.length; b++) {
                const key = bigramKey(left[a]!, right[b]!);
                if (seenNumeric.has(key)) continue;
                seenNumeric.add(key);
                const bucket = this.bigramIndex.get(key);
                if (bucket) bucket.push(id);
                else this.bigramIndex.set(key, [id]);
              }
            }
          } else {
            const key = form.han.slice(i, i + 2);
            if (!seenLiteral.has(key)) {
              seenLiteral.add(key);
              const bucket = this.literalBigramIndex.get(key);
              if (bucket) bucket.push(id);
              else this.literalBigramIndex.set(key, [id]);
            }
          }
        }
      }
    };

    for (const entry of this.kbEntries) add(entry, "kb");
    for (const entry of this.draftEntries) add(entry, "draft");
  }

  retrieve(params: {
    current: string;
    previous?: string;
    context?: readonly string[];
    hotwords?: readonly string[];
    maxResults?: number;
  }): KnowledgeMatch[] {
    if (!this.indexed.length) return [];
    const maxResults = Math.min(HARD_MAX_RESULTS, Math.max(1, params.maxResults ?? DEFAULT_MAX_RESULTS));
    const queries: PreparedQuery[] = [];
    const pushQuery = (text: string | undefined, weight: number, isCurrent: boolean) => {
      if (!text || !text.trim()) return;
      const han = extractHan(text);
      const { codes, phonetics } = this.encodeHan(han);
      queries.push({ text, han, codes, phonetics, weight, isCurrent });
    };
    pushQuery(params.current, 1.0, true);
    pushQuery(params.previous, 0.85, false);
    if (!queries.length) return [];

    const allContextText = [params.current, params.previous ?? "", ...(params.context ?? [])].join(" ");
    const hasContextCue = CONTEXT_CUE_RE.test(allContextText);

    const candidateHits = new Map<number, number>();
    const bump = (id: number) => candidateHits.set(id, (candidateHits.get(id) ?? 0) + 1);
    const literalConfusionHits = new Map<number, { span: string; isCurrent: boolean }>();

    for (const q of queries) {
      // 1. O(Q) literal confusion lookup by 2-char prefix.
      if (this.confusionPrefixIndex.size > 0) {
        for (let i = 0; i < q.text.length - 1; i++) {
          const bucket = this.confusionPrefixIndex.get(q.text.slice(i, i + 2));
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const { conf, id } = bucket[k]!;
            if (q.text.startsWith(conf, i)) {
              bump(id);
              const prev = literalConfusionHits.get(id);
              if (!prev || (!prev.isCurrent && q.isCurrent)) {
                literalConfusionHits.set(id, { span: conf, isCurrent: q.isCurrent });
              }
            }
          }
        }
      }

      // 2. Alphanumeric token lookup (e.g., 6G, AI, RCEP).
      if (this.alnumIndex.size > 0 && /[A-Za-z0-9]/.test(q.text)) {
        for (const match of q.text.matchAll(ALNUM_TOKEN)) {
          const ids = this.alnumIndex.get(match[0].toLowerCase());
          if (ids) for (let k = 0; k < ids.length; k++) bump(ids[k]!);
        }
      }

      // 3. O(Q) integer fuzzy-pinyin bigram lookup.
      const len = q.han.length;
      for (let i = 0; i < len - 1; i++) {
        const left = q.phonetics[i]!.fuzzyIds;
        const right = q.phonetics[i + 1]!.fuzzyIds;
        if (left.length > 0 && right.length > 0) {
          for (let a = 0; a < left.length; a++) {
            const l = left[a]!;
            for (let b = 0; b < right.length; b++) {
              const ids = this.bigramIndex.get(bigramKey(l, right[b]!));
              if (ids) for (let k = 0; k < ids.length; k++) bump(ids[k]!);
            }
          }
        } else if (this.literalBigramIndex.size > 0) {
          const ids = this.literalBigramIndex.get(q.han.slice(i, i + 2));
          if (ids) for (let k = 0; k < ids.length; k++) bump(ids[k]!);
        }
      }
    }

    if (!candidateHits.size) return [];

    const matches: KnowledgeMatch[] = [];
    for (const [id, hits] of candidateHits) {
      const item = this.indexed[id]!;
      const literalConfusion = literalConfusionHits.get(id);
      const best = this.scoreCandidate(item, queries, hasContextCue, hits, literalConfusion);
      if (best) matches.push(best);
    }

    matches.sort((a, b) => b.score - a.score || b.term.length - a.term.length);
    return matches.slice(0, maxResults);
  }

  private scoreCandidate(
    item: IndexedEntry,
    queries: readonly PreparedQuery[],
    hasContextCue: boolean,
    bigramHits: number,
    literalConfusion?: { span: string; isCurrent: boolean },
  ): KnowledgeMatch | null {
    const priorityBonus = (item.entry.priority ?? 5) * 0.012;
    const draftBonus = item.source === "draft" ? 0.06 : 0;

    if (literalConfusion) {
      return {
        term: item.entry.term,
        category: item.entry.category,
        ...(item.entry.desc ? { desc: item.entry.desc } : {}),
        score: 1.35 + (literalConfusion.isCurrent ? 0.1 : 0) + priorityBonus + draftBonus,
        matchedSpan: literalConfusion.span,
        exactHit: false,
        source: item.source,
      };
    }

    let bestScore = 0;
    let bestSpan = "";
    let bestExactHit = false;

    for (let qi = 0; qi < queries.length; qi++) {
      const q = queries[qi]!;
      if (q.text.includes(item.entry.term)) {
        const verbatimScore = 0.86 * q.weight + (q.isCurrent ? 0.06 : 0) + priorityBonus + draftBonus;
        if (verbatimScore > bestScore) {
          bestScore = verbatimScore;
          bestSpan = item.entry.term;
          bestExactHit = true;
        }
      }

      if (q.han.length < 2) continue;

      for (let fi = 0; fi < item.forms.length; fi++) {
        const form = item.forms[fi]!;
        const L = form.han.length;
        if (L >= 6 && bigramHits < 2) continue;
        if (L < 2 || q.han.length < L - (L >= 5 ? 1 : 0)) continue;

        const aligned = this.bestWindowMatch(q, form, item.isPerson, hasContextCue, bigramHits);
        if (!aligned) continue;

        const isExactCanonical = form.kind === "term" && aligned.span === form.han;
        const mismatchBonus = isExactCanonical ? 0 : 0.18;
        const formKindPenalty = form.kind === "alias" ? -0.02 : 0;
        const total = aligned.avgScore * q.weight
          + (q.isCurrent ? 0.08 : 0)
          + mismatchBonus
          + formKindPenalty
          + priorityBonus
          + draftBonus;

        if (total > bestScore) {
          bestScore = total;
          bestSpan = aligned.span;
          bestExactHit = isExactCanonical;
        }
      }
    }

    if (bestScore <= 0) return null;
    return {
      term: item.entry.term,
      category: item.entry.category,
      ...(item.entry.desc ? { desc: item.entry.desc } : {}),
      score: bestScore,
      matchedSpan: bestSpan,
      exactHit: bestExactHit,
      source: item.source,
    };
  }

  private bestWindowMatch(
    q: PreparedQuery,
    form: IndexedForm,
    isPerson: boolean,
    hasContextCue: boolean,
    bigramHits: number,
  ): { avgScore: number; span: string } | null {
    const qCodes = q.codes;
    const qPh = q.phonetics;
    const fCodes = form.codes;
    const fPh = form.phonetics;
    const qLen = qCodes.length;
    const L = fCodes.length;
    let bestAvg = 0;
    let bestPos = -1;

    const minMatchedLong = L <= 5 ? L - 1 : Math.ceil(L * 0.75);
    const maxMisses = L === 2 || L === 3 ? 0 : L - minMatchedLong;

    for (let i = 0; i <= qLen - L; i++) {
      let sum = 0;
      let matched = 0;
      let misses = 0;
      let exactCharCount = 0;
      let exactPinyinOrCharCount = 0;

      for (let k = 0; k < L; k++) {
        const s = scorePhonetics(qCodes[i + k]!, qPh[i + k]!, fCodes[k]!, fPh[k]!);
        if (s > 0) {
          matched++;
          sum += s;
          if (s >= 1.0) exactCharCount++;
          if (s >= 0.95) exactPinyinOrCharCount++;
        } else if (++misses > maxMisses) {
          break;
        }
      }
      if (misses > maxMisses) continue;

      const avg = sum / L;
      if (L === 2) {
        if (matched < 2) continue;
        const isVerbatim = exactCharCount === 2;
        if (!isVerbatim) {
          const span = q.han.slice(i, i + 2);
          const adjacentTitle = this.hasAdjacentTitle(q.text, span);
          if (COMMON_TWO_CHAR_STOPLIST.has(span) && !adjacentTitle) continue;
          if (isPerson) {
            const strongPhonetic = exactPinyinOrCharCount === 2 || (qCodes[i] === fCodes[0] && avg >= 0.91);
            if (!strongPhonetic) continue;
            if (!adjacentTitle && !hasContextCue) continue;
          } else if (avg < 0.85) {
            continue;
          }
        }
      } else if (L === 3) {
        if (matched < 3 || avg < 0.78) continue;
        if (isPerson && exactCharCount === 0 && exactPinyinOrCharCount < 2 && !hasContextCue) continue;
      } else {
        if (matched < minMatchedLong || avg < 0.70) continue;
      }

      if (avg > bestAvg) {
        bestAvg = avg;
        bestPos = i;
      }
    }

    if (bestPos >= 0) {
      return { avgScore: bestAvg, span: q.han.slice(bestPos, bestPos + L) };
    }

    // For long terms (L >= 5) with at least 2 bigram hits, allow 1-char ASR drop.
    if (L >= 5 && bigramHits >= 2 && qLen >= L - 1) {
      const subLen = L - 1;
      const minDropMatched = Math.ceil(subLen * 0.85);
      let dropPos = -1;
      for (let i = 0; i <= qLen - subLen; i++) {
        let bestDropSum = 0;
        let bestDropMatched = 0;
        for (let skip = 1; skip < L - 1; skip++) {
          let sum = 0;
          let matched = 0;
          for (let k = 0, fk = 0; fk < L; fk++) {
            if (fk === skip) continue;
            const s = scorePhonetics(qCodes[i + k]!, qPh[i + k]!, fCodes[fk]!, fPh[fk]!);
            if (s > 0) {
              matched++;
              sum += s;
            }
            k++;
          }
          if (sum > bestDropSum) {
            bestDropSum = sum;
            bestDropMatched = matched;
          }
        }
        const avg = (bestDropSum / L) * 0.92;
        if (bestDropMatched >= minDropMatched && avg >= 0.70 && avg > bestAvg) {
          bestAvg = avg;
          dropPos = i;
        }
      }
      if (dropPos >= 0) {
        return { avgScore: bestAvg, span: q.han.slice(dropPos, dropPos + subLen) };
      }
    }

    return null;
  }

  private hasAdjacentTitle(rawQuery: string, span: string): boolean {
    let from = 0;
    while (from < rawQuery.length) {
      const at = rawQuery.indexOf(span, from);
      if (at < 0) return false;
      const before = rawQuery.slice(Math.max(0, at - 8), at).replace(/[，、。：\s]+$/, "");
      const after = rawQuery.slice(at + span.length, at + span.length + 6).replace(/^[，、。：\s]+/, "");
      if (ADJACENT_TITLE_BEFORE_RE.test(before) || ADJACENT_TITLE_AFTER_RE.test(after)) {
        return true;
      }
      from = at + 1;
    }
    return false;
  }
}
