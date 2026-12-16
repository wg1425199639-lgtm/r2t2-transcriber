import { loadProofModel } from "./proof-model.js";

process.once("disconnect", () => process.exit(0));
const check = await loadProofModel(process.argv[2]!);
await check("欢迎参加今天的新闻发布会。", [], true);
process.on("message", async ({ text, words, final }: {text: string; words: string[]; final: boolean}) => {
  const edits = await check(text, words, final);
  process.send?.(edits);
});
process.send?.("ready");
