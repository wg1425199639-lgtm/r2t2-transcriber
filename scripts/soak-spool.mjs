// Run after compiling the scheduler. Simulates an eight-hour stalled consumer.
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { AudioSpool } from '../scheduler/dist/audio-spool.js';
import { SHORT_FRAME_BYTES as bytes, SHORT_FRAME_MS as ms } from '../scheduler/dist/config.js';
const dir = await mkdtemp(join(tmpdir(), 'r2t2-spool-'));
const file = await open(join(dir, 'test.pcm'), 'wx+');
try {
  const queue = new AudioSpool(file, bytes);
  const count = 8 * 3600 * 1000 / ms;
  const original = createHash('sha256'), replay = createHash('sha256');
  for (let i = 0; i < count; ++i) {
    const frame = Buffer.alloc(bytes, i % 251);
    frame.writeUInt32LE(i);
    original.update(frame);
    await queue.append(frame);
  }
  await file.datasync();
  assert.equal((await file.stat()).size, count * bytes);
  assert.equal(queue.backlog, count);
  while (queue.backlog) replay.update(await queue.next());
  const hash = original.digest('hex');
  assert.equal(replay.digest('hex'), hash);
  console.log({count, bytes:queue.readBytes, hash, maxRSS:process.resourceUsage().maxRSS});
} finally {
  await file.close();
  await rm(dir,{recursive:true,force:true});
}
