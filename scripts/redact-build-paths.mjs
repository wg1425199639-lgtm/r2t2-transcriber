// Apply only to staged executable copies before ad-hoc signing. Keep byte
// lengths and all file offsets intact, including Rust string slice lengths.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const home = homedir();
const root = realpathSync(".");
const prefixes = [root, realpathSync("third_party/audio.cpp"), join(home, ".cargo")]
  .filter(p => p.startsWith(home + "/")).sort((a,b) => b.length - a.length);
for (const path of process.argv.slice(2)) {
  const data = readFileSync(path);
  let changed = false;
  for (const prefix of prefixes) {
    const from = Buffer.from(prefix);
    const replacement = Buffer.from("/build".padEnd(from.length, "_"));
    for (let at = data.indexOf(from); at !== -1; at = data.indexOf(from, at + from.length)) {
      replacement.copy(data, at);
      changed = true;
    }
  }
  if (changed) writeFileSync(path, data);
  if (data.includes(home + "/")) console.warn("Unmapped home directory in", path);
}
