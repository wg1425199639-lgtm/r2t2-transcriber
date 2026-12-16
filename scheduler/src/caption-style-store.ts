import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { DATA_DIR } from "./config.js";

export const captionFontPresetSchema = z.enum(["heiti", "pingfang", "sarasa", "songti"]);
export type CaptionFontPreset = z.infer<typeof captionFontPresetSchema>;

const captionStyleSchema = z.object({
  fontSize: z.number().int().min(16).max(96),
  maxLines: z.number().int().min(1).max(4),
  maxChars: z.number().int().min(12).max(80),
  fontPreset: captionFontPresetSchema.default("heiti"),
});

export type CaptionStyle = z.infer<typeof captionStyleSchema>;

export const DEFAULT_CAPTION_STYLE: CaptionStyle = {
  fontSize: 28,
  maxLines: 2,
  maxChars: 28,
  fontPreset: "heiti",
};

export class CaptionStyleStore {
  private data: CaptionStyle = { ...DEFAULT_CAPTION_STYLE };

  constructor(private readonly path = join(DATA_DIR, "caption-style.json")) {}

  load(): CaptionStyle {
    let contents: string | undefined;
    try {
      contents = readFileSync(this.path, "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
    if (contents !== undefined) {
      this.data = captionStyleSchema.parse(JSON.parse(contents));
    }
    return this.get();
  }

  get(): CaptionStyle {
    return { ...this.data };
  }

  set(next: CaptionStyle): CaptionStyle {
    const parsed = captionStyleSchema.parse(next);
    const directory = dirname(this.path);
    mkdirSync(directory, { recursive: true });
    const temporaryPath = join(directory, `.caption-style-${randomUUID()}.tmp`);
    const fd = openSync(temporaryPath, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify(parsed) + "\n", "utf8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporaryPath, this.path);
    } catch (error) {
      try {
        unlinkSync(temporaryPath);
      } catch {
        // Preserve original failure.
      }
      throw error;
    }
    this.data = parsed;
    return this.get();
  }
}
