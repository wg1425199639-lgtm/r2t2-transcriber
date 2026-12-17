import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  KnowledgeStore,
  PinyinLexicon,
  extractDraftTerms,
  formatKnowledgeHint,
  toFuzzyPinyin,
} from "./phonetic-rag.js";
import { clientMessageSchema, serverMessageSchema } from "./protocol.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function resolveTestProofDir(): string {
  const candidates = [
    process.env.PROOF_DIR,
    resolve(import.meta.dirname, "../../models/proof"),
    resolve(import.meta.dirname, "../../../proof"),
  ].filter((p): p is string => Boolean(p));
  for (const dir of candidates) {
    if (existsSync(join(dir, "vocab.txt")) && existsSync(join(dir, "pinyin.txt"))) return dir;
  }
  throw new Error("Could not find models/proof/vocab.txt for phonetic-rag tests");
}

function buildTestStore(): KnowledgeStore {
  const lexicon = PinyinLexicon.fromProofDir(resolveTestProofDir());
  const store = new KnowledgeStore(join(tmpdir(), "nonexistent-kb-dir"), resolveTestProofDir(), lexicon);
  store.setEntriesForTest([
    { term: "新质生产力", category: "政策热词", desc: "以创新为主导的先进生产力质态", confusions: ["新智生产力"], priority: 10 },
    { term: "十五五规划", category: "政策热词", desc: "2026-2030年国民经济和社会发展规划", confusions: ["食物五规划"], priority: 10 },
    { term: "具身智能", category: "政策热词", desc: "AI与物理实体融合的智能形态", confusions: ["巨身智能"], priority: 10 },
    { term: "两重两新", category: "政策热词", desc: "国家重大战略安全建设与设备更新以旧换新", confusions: ["两众两新"], priority: 10 },
    { term: "低空经济", category: "政策热词", desc: "无人机与通用航空等低空产业", confusions: ["地空经济"], priority: 10 },
    { term: "银发经济", category: "政策热词", desc: "老龄化背景下的养老与涉老产业", confusions: ["引发经济"], priority: 10 },
    { term: "深入整治内卷式竞争", category: "政策热词", desc: "2026年反内卷官方规范表述", aliases: ["内卷式竞争"], confusions: ["内卷是竞争"], priority: 10 },
    { term: "营商环境", category: "政策热词", desc: "市场化法治化国际化政务与市场生态", confusions: ["硬伤环境"], priority: 10 },
    { term: "超长期特别国债", category: "政策热词", desc: "支持两重两新的财政政策工具", priority: 10 },
    { term: "链主企业", category: "易错纠偏", desc: "产业链核心龙头企业", confusions: ["连主企业"], priority: 10 },
    { term: "源网荷储", category: "易错纠偏", desc: "电源电网负荷储能一体化协同", confusions: ["源网河储"], priority: 10 },
    { term: "郑栅洁", category: "部委负责人", desc: "国家发改委主任", priority: 10 },
    { term: "蓝佛安", category: "部委负责人", desc: "财政部部长", priority: 10 },
    { term: "潘功胜", category: "部委负责人", desc: "中国人民银行行长", priority: 10 },
    { term: "阴和俊", category: "部委负责人", desc: "科学技术部部长", priority: 10 },
    { term: "谌贻琴", category: "中央领导", desc: "国务委员", priority: 10 },
    { term: "丁薛祥", category: "中央领导", desc: "中共中央政治局常委、国务院副总理", priority: 10 },
    { term: "吴清", category: "部委负责人", desc: "中国证监会主席", priority: 9 },
    { term: "王毅", category: "中央领导", desc: "中央政治局委员、外交部长", priority: 10 },
    { term: "包钢", category: "地方领导", desc: "内蒙古自治区主席", priority: 8 },
    { term: "尹力", category: "地方领导", desc: "北京市委书记", priority: 9 },
    { term: "殷勇", category: "地方领导", desc: "北京市市长", priority: 9 },
    { term: "贺荣", category: "部委负责人", desc: "司法部部长", priority: 8 },
    { term: "林武", category: "地方领导", desc: "山东省委书记", priority: 8 },
    { term: "李希", category: "中央领导", desc: "中央纪委书记", priority: 10 },
    { term: "罗文", category: "地方领导", desc: "河北省委书记", priority: 8 },
    { term: "余杭区", category: "新区开发区", desc: "杭州数字经济核心区", priority: 9 },
    { term: "雄安新区", category: "新区开发区", desc: "河北国家级新区", priority: 10 },
    { term: "粤港澳大湾区", category: "区域战略", desc: "广东九市与港澳协同发展区", priority: 10 },
    { term: "工信部", category: "机构简称", desc: "工业和信息化部", priority: 10 },
    { term: "国资委", category: "机构简称", desc: "国务院国资委", priority: 10 },
  ]);
  return store;
}

describe("phonetic fuzzy normalization & lexicon", () => {
  it("normalizes flat/retroflex, front/back nasal, n/l, and f/h confusions", () => {
    expect(toFuzzyPinyin("zhang")).toBe(toFuzzyPinyin("zan"));
    expect(toFuzzyPinyin("cheng")).toBe(toFuzzyPinyin("cen"));
    expect(toFuzzyPinyin("shing")).toBe(toFuzzyPinyin("sin"));
    expect(toFuzzyPinyin("nan")).toBe(toFuzzyPinyin("lan"));
    expect(toFuzzyPinyin("fo")).toBe(toFuzzyPinyin("huo"));
    expect(toFuzzyPinyin("feng")).toBe(toFuzzyPinyin("hen"));
  });

  it("loads vocab.txt and pinyin.txt from models/proof", () => {
    const lexicon = PinyinLexicon.fromProofDir(resolveTestProofDir());
    expect(lexicon.size).toBeGreaterThan(6000);
    expect(lexicon.exact("郑")).toContain("zheng");
    expect(lexicon.charScore("郑", "政")).toBe(0.95);
    expect(lexicon.charScore("蓝", "南")).toBe(0.78);
    expect(lexicon.charScore("佛", "活")).toBe(0.78);
  });
});

describe("Phonetic RAG positive retrieval & anti-false-positive guardrails", () => {
  it("retrieves policy, leader, and place corrections across homophone and fuzzy ASR errors", () => {
    const store = buildTestStore();

    const hitTerms = (current: string, previous?: string) =>
      store.retrieve({ current, previous }).map(m => m.term);

    // Policy homophone / fuzzy errors
    expect(hitTerms("我们要加快培育新智生产力")).toContain("新质生产力");
    expect(hitTerms("今年是食物五规划的开局之年")).toContain("十五五规划");
    expect(hitTerms("推动巨身智能和地空经济加快落地")).toEqual(expect.arrayContaining(["具身智能", "低空经济"]));
    expect(hitTerms("持续支持两众两新和引发经济")).toEqual(expect.arrayContaining(["两重两新", "银发经济"]));
    expect(hitTerms("深入整治内卷是竞争，优化硬伤环境")).toEqual(expect.arrayContaining(["深入整治内卷式竞争", "营商环境"]));
    expect(hitTerms("发行超长机特别国在支持重大项目")).toContain("超长期特别国债");
    expect(hitTerms("培育连主企业并推进源网河储项目")).toEqual(expect.arrayContaining(["链主企业", "源网荷储"]));

    // 3-char leader names (exact homophone, n/l, f/h, flat/retroflex)
    expect(hitTerms("国家发改委主任郑善杰主持召开会议")).toContain("郑栅洁");
    expect(hitTerms("财政部长南佛安介绍了今年预算安排")).toContain("蓝佛安");
    expect(hitTerms("财政部长蓝活安出席了新闻发布会")).toContain("蓝佛安");
    expect(hitTerms("央行行长潘公胜谈适度宽松货币政策")).toContain("潘功胜");
    expect(hitTerms("科技部长殷和俊到重点实验室调研")).toContain("阴和俊");
    expect(hitTerms("国务委员陈贻琴出席了开幕式")).toContain("谌贻琴");
    expect(hitTerms("副总理丁学祥发表主旨讲话")).toContain("丁薛祥");

    // 2-char leader names WITH political/title context cues
    expect(hitTerms("证监会主席无情在会上发表重要讲话")).toContain("吴清");
    expect(hitTerms("外交部长王艺回答了中外记者提问")).toContain("王毅");
    expect(hitTerms("内蒙古自治区主席包干在调研中强调")).toContain("包钢");

    // Places & agencies
    expect(hitTerms("我们在鱼杭区实地考察数字产业园")).toContain("余杭区");
    expect(hitTerms("推动熊安新区与越港澳大湾区协同创新")).toEqual(expect.arrayContaining(["雄安新区", "粤港澳大湾区"]));
    expect(hitTerms("公信部和国字委联合印发实施方案")).toEqual(expect.arrayContaining(["工信部", "国资委"]));

    // Previous + current joint retrieval
    expect(hitTerms("要加快发展新智生产力", "昨天郑善杰在会上指出")).toEqual(
      expect.arrayContaining(["新质生产力", "郑栅洁"]),
    );
  });

  it("blocks false-positive matches on normal everyday words (anti-overcorrection)", () => {
    const store = buildTestStore();

    const hitTerms = (current: string) => store.retrieve({ current }).map(m => m.term);

    expect(hitTerms("这个方案太无情了，大家都很生气")).not.toContain("吴清");
    expect(hitTerms("我们采取包干制把这个小工程干完")).not.toContain("包钢");
    expect(hitTerms("这家公司今年盈利非常不错，资金引流很快")).not.toContain("尹力");
    expect(hitTerms("这家公司今年盈利非常不错，资金引流很快")).not.toContain("殷勇");
    expect(hitTerms("他们之间合作非常合理，气氛也很和平")).not.toContain("贺荣");
    expect(hitTerms("小区里的林木需要定期修剪维护")).not.toContain("林武");
    expect(hitTerms("大家要认真学习历史和逻辑，把论文写好")).not.toContain("李希");
    expect(hitTerms("大家要认真学习历史和逻辑，把论文写好")).not.toContain("罗文");
    expect(hitTerms("今天的讨论内容很普通，没有唯一标准答案")).not.toContain("王毅");
  });

  it("loads directory files gracefully, supports hot reload and draft import/clear", () => {
    const dir = mkdtempSync(join(tmpdir(), "r2t2-kb-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "a.json"),
      JSON.stringify({
        version: 1,
        updatedAt: "2026-12-16",
        entries: [{ term: "余杭区", category: "地名区划", desc: "杭州数字经济核心区" }],
      }),
      "utf8",
    );
    writeFileSync(join(dir, "broken.json"), "{ invalid json", "utf8");

    const store = new KnowledgeStore(dir, resolveTestProofDir());
    const status = store.load();
    expect(status.ready).toBe(true);
    expect(status.totalEntries).toBe(1);
    expect(status.pinyinReady).toBe(true);
    expect(status.error).toContain("broken.json");

    // Import temporary speech draft (.md)
    const draft = [
      "# 2026年杭州滨江数智大会发言稿",
      "今天非常高兴邀请到滨江区委书记张明远同志出席开幕式，共同见证《钱塘江数智谷》二期工程启动。",
      "钱塘江数智谷将重点布局算力芯片与具身智能，打造钱塘江数智谷创新高地。",
    ].join("\n");
    const extracted = extractDraftTerms(draft);
    expect(extracted.map(e => e.term)).toEqual(expect.arrayContaining(["张明远", "钱塘江数智谷"]));

    const afterImport = store.importDraft("speech.md", draft);
    expect(afterImport.draftEntries).toBeGreaterThan(0);
    expect(afterImport.draftFilename).toBe("speech.md");

    // Phonetic fuzzy match against temporary draft terms
    expect(store.retrieve({ current: "刚才区委书记张明元在会上发言" }).map(m => m.term)).toContain("张明远");
    expect(store.retrieve({ current: "全面推进钱塘江数制谷二期建设" }).map(m => m.term)).toContain("钱塘江数智谷");

    const afterClear = store.clearDraft();
    expect(afterClear.draftEntries).toBe(0);
    expect(afterClear.draftFilename).toBeUndefined();
    expect(store.retrieve({ current: "全面推进钱塘江数制谷二期建设" }).map(m => m.term)).not.toContain("钱塘江数智谷");
  });

  it("caps formatted prompt hint strictly under 240 chars and runs under 1ms per query", () => {
    const many = Array.from({ length: 15 }, (_, i) => ({
      term: `示例政策词条${i}`,
      category: "政策热词",
      desc: "这是一个用于测试长度上限的简短说明文本",
      score: 1.0,
      matchedSpan: `示例政策词条${i}`,
      exactHit: false,
      source: "kb" as const,
    }));
    const hint = formatKnowledgeHint(many);
    expect(hint.length).toBeLessThanOrEqual(240);

    // Performance check on real knowledge directory if present, else test store.
    const realKbDir = "/Users/chu/Library/Application Support/com.r2t2.transcriber/data/knowledge";
    const store = existsSync(realKbDir)
      ? new KnowledgeStore(realKbDir, resolveTestProofDir())
      : buildTestStore();
    if (existsSync(realKbDir)) store.load();

    // Warm up JIT
    store.retrieve({ current: "国家发改委主任郑善杰强调要加快发展新智生产力和地空经济" });

    const iterations = 100;
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      store.retrieve({
        previous: "昨天中央经记工作会议强调了加力四问和投资鱼人",
        current: "国家发改委主任郑善杰表示要在鱼杭区和熊安新区推进新智生产力与超长机特别国在落地",
      });
    }
    const avgMs = (performance.now() - t0) / iterations;
    expect(avgMs).toBeLessThan(1.0);
  });

  it("validates new knowledge WebSocket protocol schemas", () => {
    expect(clientMessageSchema.safeParse({ type: "knowledge.get" }).success).toBe(true);
    expect(clientMessageSchema.safeParse({ type: "knowledge.reload" }).success).toBe(true);
    expect(clientMessageSchema.safeParse({
      type: "knowledge.importDraft",
      filename: "brief.md",
      content: "测试发言稿内容",
    }).success).toBe(true);
    expect(clientMessageSchema.safeParse({ type: "knowledge.clearDraft" }).success).toBe(true);
    expect(serverMessageSchema.safeParse({
      type: "knowledge.status",
      ready: true,
      totalEntries: 380,
      draftEntries: 12,
      draftFilename: "brief.md",
      files: [{ name: "policies.json", entries: 100, updatedAt: "2026-12-16" }],
      dir: "/tmp/knowledge",
      pinyinReady: true,
    }).success).toBe(true);
  });
});

it("requires matching context and refuses a minority draft spelling", () => {
  const store = new KnowledgeStore(undefined, undefined, PinyinLexicon.fromPairs([
    ["园", ["yuan"]], ["圆", ["yuan"]], ["元", ["yuan"]],
  ]));
  store.importDraft("brief.txt", "今年新圆区将开放。园区运行。园区管理。参观新园区的展览。");
  expect(store.draftCorrections("今年新园区将开放")).toEqual([]);
  expect(store.draftCorrections("参观新元区的展览")).toEqual([{ offset: 3, from: "元", to: "园" }]);
  expect(store.draftCorrections("参观新年区的展览")).toEqual([]);
  store.clearDraft();
  expect(store.draftCorrections("参观新元区的展览")).toEqual([]);
});

it("suggests only a unique roster match beside an honorific", () => {
  const store = new KnowledgeStore(undefined, undefined, PinyinLexicon.fromPairs([
    ["明", ["ming"]], ["铭", ["ming"]], ["鸣", ["ming"]],
  ]));
  expect(store.nameSuggestions("有请张小明先生", ["张小铭"])).toEqual([{ offset: 2, from: "张小明", to: "张小铭" }]);
  expect(store.nameSuggestions("有请张小明先生", ["张小铭", "张小鸣"])).toEqual([]);
  expect(store.nameSuggestions("有请张小明先生", ["张小明", "张小铭"])).toEqual([]);
  expect(store.nameSuggestions("有请张小明发言", ["张小铭"])).toEqual([]);
  expect(store.nameSuggestions("有请张小明女士", ["李小铭"])).toEqual([]);
});
