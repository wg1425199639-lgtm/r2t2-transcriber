import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { blocks, cutAfter, type AudioBlock } from "./batch.js";
import { BATCH_MAX_BYTES, BATCH_MAX_MS, BATCH_TAIL_MS, VAD_WINDOW_BYTES, VAD_WINDOW_MS } from "./config.js";

async function segment(bytes: Buffer, speech: number, size = bytes.length) {
  const directory = await mkdtemp(join(tmpdir(), "batch-test-"));
  const path = join(directory, "audio.pcm");
  await writeFile(path, bytes);
  const file = await open(path, "r");
  let calls = 0;
  const vad = { processWindow: async () => { calls++; return speech; } };
  try {
    const result: AudioBlock[] = [];
    for await (const part of blocks(file, size, vad)) result.push(part);
    expect(calls).toEqual(Math.ceil(size / VAD_WINDOW_BYTES));
    return result;
  } finally {
    await file.close();
    await rm(directory, { recursive: true });
  }
}

describe("offline segmentation", () => {
  it("preserves every sample across blocks, including an incomplete last window", async () => {
    const bytes = randomBytes(BATCH_MAX_BYTES * 3 + 14);
    const parts = await segment(bytes, 1);
    expect(parts.every(({ pcm, voiced }) => voiced && pcm.length <= BATCH_MAX_BYTES)).toBe(true);
    expect(Buffer.concat(parts.map((p) => p.pcm)).equals(bytes)).toBe(true);
    expect(parts.at(-1)!.end - parts.at(-1)!.start).toBeGreaterThanOrEqual(BATCH_TAIL_MS / 1000);
    for (let i = 1; i < parts.length; i++) expect(parts[i]!.start).toBe(parts[i - 1]!.end);
  });
  it("cuts inside the natural pause", () => {
    const frames = Array.from({ length: BATCH_MAX_MS / VAD_WINDOW_MS }, (_, i) =>
      i >= 610 && i < 628 ? { power: 0, speech: 0 } : { power: 100000, speech: 1 });
    const cut = cutAfter(frames, 45000);
    expect(cut).toBeGreaterThan(610);
    expect(cut).toBeLessThan(628);
  });
  it("still cuts inside a pause under noisy conference room ambient floor", () => {
    const frames = Array.from({ length: BATCH_MAX_MS / VAD_WINDOW_MS }, (_, i) =>
      i >= 500 && i < 518 ? { power: 340_000, speech: 0.05 } : { power: 4_300_000, speech: 0.9 });
    const cut = cutAfter(frames, 45000);
    expect(cut).toBeGreaterThan(500);
    expect(cut).toBeLessThan(518);
  });
  it("does not request text for silence", async () => {
    expect((await segment(Buffer.alloc(BATCH_MAX_BYTES), 0)).map((p) => p.voiced)).toEqual([false]);
  });
  it("rejects invalid and truncated recordings", async () => {
    await expect(segment(Buffer.alloc(1), 0)).rejects.toThrow("采样");
    await expect(segment(Buffer.alloc(2), 0, 20)).rejects.toThrow("截断");
  });
});
