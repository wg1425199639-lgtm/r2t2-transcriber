// Known-answer text pairs only. This is not a speech recognition accuracy benchmark.
import assert from "node:assert/strict";
import { loadProofModel } from "../scheduler/dist/proof-model.js";

const check = await loadProofModel(process.argv[2] || "models/proof");
const pairs = [
  ["今天的新闻发步会正式开始。", "步", "布"],
  ["本次活动取得了圆满成攻。", "攻", "功"],
  ["我们将进一步完膳公共服务体系。", "膳", "善"],
  ["我们需要持续改善生态环竟。", "竟", "境"],
  ["今年我国经济发站总体平稳。", "站", "展"],
  ["我们将持续激发市场主提活力。", "提", "体"],
  ["本届大会的开慕式将于明天举行。", "慕", "幕"],
  ["下周将举型新闻发布会。", "型", "行"],
  ["此次活动由市正府主办。", "正", "政"],
  ["我们将全力推近重点项目建设。", "近", "进"],
  ["要继续优化营商环镜。", "镜", "境"],
  ["我们会继续加大研法投入。", "法", "发"],
  ["嗯，我们打算那个，扩达内需。", "达", "大"],
  ["今年上半年，产品的销受额增长了。", "受", "售"],
  ["下面，请大家看一下这张图标。", "标", "表"],
  ["我们将不断提高服务质亮。", "亮", "量"],
  ["非常感谢大家的关心和支迟。", "迟", "持"],
  ["有记者问到这个问题，我们要深入研就。", "就", "究"],
  ["这个，呃，我们会尽快落时相关政策。", "时", "实"],
  ["这个项目已经正是启动了。", "是", "式"],
];
const clean = [
  ...pairs.map(([text, from, to]) => text.replace(from, to)),
  "我说的是图标，不是图表。", "下调了百分之零点七，不是七个百分点。",
  "发言人王晓明先生，您好。", "我想说的是，呃，不不不，应该是下个月。",
  "我们不准备取消这项政策。", "项目代号为 A3，预计2027年上线。",
  "今天请到李想先生和周正女士。", "这份报告叫《成攻的故事》。",
  "我们这次那个，嗯，今天就讲这么多。", "我们的品牌叫环镜科技。"
];
let correct = 0, wrong = 0, changed = 0;
for (const [text, from, to] of pairs) {
  const edits = await check(text, [], true);
  if (edits.length === 1 && edits[0].offset === text.indexOf(from) && edits[0].to === to) correct++;
  else if (edits.length) wrong++;
}
for (const text of clean) if ((await check(text, ["环镜科技"], true)).length) changed++;
console.log({ pairs: pairs.length, correct, wrong, skipped: pairs.length - correct - wrong, controls: clean.length, changed });
assert.ok(correct >= 10);
assert.equal(wrong, 0);
assert.equal(changed, 0);
