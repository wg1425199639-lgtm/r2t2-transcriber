import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { DATA_DIR } from "./config.js";

export const DEFAULT_LLM_BASE_URL = "http://127.0.0.1:1234/v1";

const proofLlmConfigSchema = z.object({
  enabled: z.boolean(),
  baseUrl: z.string(),
  model: z.string(),
  apiKey: z.string(),
});

export type ProofLlmConfig = z.infer<typeof proofLlmConfigSchema>;

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed || DEFAULT_LLM_BASE_URL;
}

export class ProofLlmStore {
  private data: ProofLlmConfig = {
    enabled: false,
    baseUrl: DEFAULT_LLM_BASE_URL,
    model: "",
    apiKey: "",
  };

  constructor(private readonly path = join(DATA_DIR, "proof-llm.json")) {}

  load(): ProofLlmConfig {
    let contents: string | undefined;
    try {
      contents = readFileSync(this.path, "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }

    if (contents !== undefined) {
      const parsed = proofLlmConfigSchema.parse(JSON.parse(contents));
      this.data = {
        enabled: parsed.enabled,
        baseUrl: normalizeBaseUrl(parsed.baseUrl),
        model: parsed.model.trim(),
        apiKey: parsed.apiKey.trim(),
      };
    }
    return this.get();
  }

  get(): ProofLlmConfig {
    return { ...this.data };
  }

  set(data: ProofLlmConfig): ProofLlmConfig {
    const next: ProofLlmConfig = {
      enabled: data.enabled,
      baseUrl: normalizeBaseUrl(data.baseUrl),
      model: data.model.trim(),
      apiKey: data.apiKey.trim(),
    };

    const directory = dirname(this.path);
    mkdirSync(directory, { recursive: true });
    const temporaryPath = join(directory, `.proof-llm-${randomUUID()}.tmp`);
    const fd = openSync(temporaryPath, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify(next) + "\n", "utf8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporaryPath, this.path);
    } catch (error) {
      try {
        unlinkSync(temporaryPath);
      } catch {
        // Preserve original write/rename failure.
      }
      throw error;
    }

    this.data = next;
    return this.get();
  }
}
