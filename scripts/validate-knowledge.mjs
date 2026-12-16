#!/usr/bin/env node
/**
 * 校验本地政企/政策/地名/领导人知识库 JSON 格式、重复词条、拼音词典覆盖率与时效性。
 * 用法：
 *   node scripts/validate-knowledge.mjs [knowledgeDir] [proofDir]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const HAN = /^[一-鿿]$/;
const defaultKnowledgeDir = join(
  homedir(),
  "Library/Application Support/com.r2t2.transcriber/data/knowledge",
);
const defaultProofDir = process.env.PROOF_DIR || resolve("models/proof");

const knowledgeDir = process.argv[2] || defaultKnowledgeDir;
const proofDir = process.argv[3] || defaultProofDir;

if (!existsSync(knowledgeDir)) {
  console.error(`❌ 知识库目录不存在：${knowledgeDir}`);
  process.exit(1);
}

const pinyinChars = new Set();
const vocabPath = join(proofDir, "vocab.txt");
const pinyinPath = join(proofDir, "pinyin.txt");
if (existsSync(vocabPath) && existsSync(pinyinPath)) {
  const vocab = readFileSync(vocabPath, "utf8").split(/\r?\n/);
  const sounds = readFileSync(pinyinPath, "utf8").split(/\r?\n/);
  for (let i = 0; i < Math.min(vocab.length, sounds.length); i++) {
    if (vocab[i]?.length === 1 && HAN.test(vocab[i]) && sounds[i]?.trim()) {
      pinyinChars.add(vocab[i]);
    }
  }
  console.log(`✓ 拼音词典已加载：${pinyinChars.size} 个汉字 (${proofDir})`);
} else {
  console.warn(`⚠️ 未找到拼音词典 (${proofDir})，跳过汉字拼音覆盖率校验`);
}

const files = readdirSync(knowledgeDir)
  .filter(name => name.endsWith(".json") && !name.startsWith("."))
  .sort();

let totalEntries = 0;
let errors = 0;
const seenTerms = new Map();
const missingPinyin = new Set();
const now = Date.now();

for (const name of files) {
  const fullPath = join(knowledgeDir, name);
  let data;
  try {
    data = JSON.parse(readFileSync(fullPath, "utf8"));
  } catch (err) {
    console.error(`❌ ${name}: JSON 解析失败 - ${err.message}`);
    errors++;
    continue;
  }

  if (!Array.isArray(data.entries)) {
    console.error(`❌ ${name}: 缺少 entries 数组`);
    errors++;
    continue;
  }

  let ageNote = "";
  if (typeof data.updatedAt === "string") {
    const ts = Date.parse(data.updatedAt);
    if (!Number.isNaN(ts)) {
      const days = Math.floor((now - ts) / 86_400_000);
      ageNote = days > 90 ? ` (⚠️ 已 ${days} 天未刷新)` : ` (更新于 ${data.updatedAt})`;
    }
  }

  let fileValid = 0;
  for (const [idx, entry] of data.entries.entries()) {
    if (!entry || typeof entry.term !== "string" || entry.term.trim().length < 2) {
      console.error(`❌ ${name}[${idx}]: 无效 term`);
      errors++;
      continue;
    }
    const term = entry.term.trim();
    if (seenTerms.has(term)) {
      console.warn(`⚠️ 重复词条「${term}」同时出现在 ${seenTerms.get(term)} 与 ${name}`);
    } else {
      seenTerms.set(term, name);
    }
    if (entry.desc && entry.desc.length > 40) {
      console.warn(`⚠️ ${name}「${term}」desc 偏长 (${entry.desc.length} 字)，建议 ≤ 24 字以节省 token`);
    }
    if (pinyinChars.size > 0) {
      for (const ch of term) {
        if (HAN.test(ch) && !pinyinChars.has(ch)) missingPinyin.add(`${ch}(${term})`);
      }
    }
    fileValid++;
  }

  totalEntries += fileValid;
  console.log(`  - ${name}: ${fileValid} 条${ageNote}`);
}

if (missingPinyin.size > 0) {
  console.warn(`⚠️ 以下汉字在 vocab.txt/pinyin.txt 中无拼音条目（检索时按字面兜底）：${[...missingPinyin].join("、")}`);
}

console.log(`\n总计：${files.length} 个文件，${totalEntries} 条词条，${seenTerms.size} 个唯一词条，错误数：${errors}`);
if (errors > 0) process.exit(1);
