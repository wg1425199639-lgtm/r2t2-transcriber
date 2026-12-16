import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { recentRecordings } from "./recovery.js";
import { clientMessageSchema } from "./protocol.js";

describe("recovery", () => {
  it("allows session IDs only and rejects client-supplied paths", () => {
    const request = { type: "recovery.start", id: randomUUID() };
    expect(clientMessageSchema.safeParse(request).success).toBe(true);
    expect(clientMessageSchema.safeParse({ ...request, id: "../old" }).success).toBe(false);
    expect(clientMessageSchema.safeParse({ ...request, path: "/tmp/other.pcm" }).success).toBe(false);
  });
  it("shows recent complete samples and flags pending sessions without following links", async () => {
    const base = await mkdtemp(join(tmpdir(), "recent-"));
    const dir = join(base, "sessions");
    try {
      await mkdir(dir);
      const file = (id: string) => join(dir, id + ".pcm");
      const latest = randomUUID();
      await writeFile(file(latest), Buffer.alloc(32000));
      await writeFile(join(dir, latest + ".pending"), "");
      await symlink(file(latest), file(randomUUID()));
      await writeFile(file(randomUUID()), Buffer.alloc(1));
      await writeFile(file("other"), Buffer.alloc(2));
      for (let i = 0; i < 51; i++) {
        const path = file(randomUUID());
        await writeFile(path, Buffer.alloc(2));
        await utimes(path, 1, 10 + i);
      }
      const { files } = await recentRecordings(base);
      expect(files).toHaveLength(50);
      expect(files[0]).toMatchObject({ id: latest, seconds: 1, pending: true });
      expect(files[1]?.saved).toBe(60000);
      expect(files.at(-1)?.saved).toBe(12000);
    } finally { await rm(base, { recursive: true }); }
  });
});
