import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { AudioSpool } from "./audio-spool.js";
import { FRAME_BYTES, SHORT_FRAME_BYTES } from "./config.js";

test.each([FRAME_BYTES, SHORT_FRAME_BYTES])("disk catch-up preserves PCM and offsets (%i)", async size => {
  const dir = await mkdtemp(join(tmpdir(), "r2t2-audio-"));
  const path = join(dir, "recording.pcm");
  const file = await open(path, "wx+");
  try {
    const queue = new AudioSpool(file, size);
    const frames = Array.from({length: 256}, (_, i) => Buffer.alloc(size, i));
    for (const frame of frames.slice(0, 200)) await queue.append(frame);
    expect(queue.readBytes).toBe(0);
    const recovered: Buffer[] = [];
    for (const frame of frames.slice(200)) {
      const [read] = await Promise.all([queue.next(), queue.append(frame)]);
      recovered.push(read);
    }
    while (queue.backlog) recovered.push(await queue.next());
    const expected = Buffer.concat(frames);
    expect(queue.readBytes).toBe(expected.length);
    expect(Buffer.concat(recovered).equals(expected)).toBe(true);
    expect((await readFile(path)).equals(expected)).toBe(true);
    await expect(queue.next()).rejects.toThrow("empty");
    await expect(queue.append(Buffer.alloc(1))).rejects.toThrow("length");
    await file.close();
    await expect(queue.append(Buffer.alloc(size))).rejects.toThrow();
    expect(queue.backlog).toBe(0);
  } finally {
    await file.close();
    await rm(dir, {recursive:true, force:true});
  }
});
