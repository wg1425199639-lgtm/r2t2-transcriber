import { fork, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { VAD_MODEL_PATH } from "./config.js";
import type { Edit } from "./proof-model.js";

export type ProofStatus = "missing" | "loading" | "ready" | "failed";
type Job = { text: string; final: boolean; words: string[]; done: (edits: Edit[]) => void };

// A native model crash, stall or missing resource must never block the audio scheduler.
export class ProofService {
  status: ProofStatus = "missing";
  private child?: ChildProcess;
  private timer?: NodeJS.Timeout;
  private current?: Job;
  private pending?: Job;

  constructor(private readonly notify: (status: ProofStatus) => void) {}

  start(dir = process.env.PROOF_DIR || join(dirname(VAD_MODEL_PATH), "proof")): void {
    if (this.child || !existsSync(join(dir, "model.onnx"))) return;
    this.status = "loading";
    this.notify(this.status);
    try {
      const child = this.child = fork(new URL("./proof-child.js", import.meta.url), [dir], {
        stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [],
      });
      const onFailure = () => { if (this.child === child) this.fail(); };
      child.once("error", onFailure);
      child.once("exit", onFailure);
      this.timer = setTimeout(this.fail, 20000);
      child.on("message", (reply: "ready" | Edit[]) => {
        if (this.child !== child) return;
        clearTimeout(this.timer);
        if (reply === "ready") {
          this.status = "ready";
          this.notify(this.status);
          return;
        }
        this.current?.done(reply);
        this.current = undefined;
        const next = this.pending;
        this.pending = undefined;
        if (next) this.submit(next);
      });
    } catch { this.fail(); }
  }

  submit(job: Job): void {
    if (this.status !== "ready" || !this.child) return;
    if (this.current) {
      this.pending = job;
      return;
    }
    this.current = job;
    this.timer = setTimeout(this.fail, 4000);
    const { text, words, final } = job;
    try { this.child.send({ text, words, final }); } catch { this.fail(); }
  }

  private readonly fail = (): void => {
    if (this.status !== "loading" && this.status !== "ready") return;
    this.close();
    this.status = "failed";
    this.notify(this.status);
  };

  close(notify = false): void {
    clearTimeout(this.timer);
    const wasActive = this.status !== "missing";
    this.status = "missing";
    this.current = this.pending = undefined;
    this.child?.kill();
    this.child = undefined;
    if (notify && wasActive) this.notify(this.status);
  }
}
