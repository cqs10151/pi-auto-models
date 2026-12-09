/**
 * Data layer: types & config persistence
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface ModelSlot {
  provider: string;
  model: string;
  thinking: ThinkingLevel;
}

export interface AutoModelConfig {
  models?: Array<ModelSlot | null>;
}

export const MAX_SLOTS = 4;
const CONFIG_FILE = join(getAgentDir(), "auto-model.json");

export const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

/**
 * 安全的原子文件写入
 */
function safeWriteJsonSync(filePath: string, data: unknown): void {
  try {
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true });
    const tempPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tempPath, JSON.stringify(data, null, 2), "utf-8");
    renameSync(tempPath, filePath);
  } catch (err) {
    console.error("[pi-auto-models] Failed to atomically write config:", err);
  }
}

function sanitizeSlot(raw: unknown): ModelSlot | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<ModelSlot>;
  if (typeof candidate.provider !== "string" || typeof candidate.model !== "string") {
    return null;
  }
  const provider = candidate.provider.trim();
  const model = candidate.model.trim();
  if (!provider || !model) return null;

  const thinking: ThinkingLevel =
    candidate.thinking && VALID_THINKING_LEVELS.includes(candidate.thinking)
      ? candidate.thinking
      : "off";

  return { provider, model, thinking };
}

/**
 * 读取 M1~M4 槽位配置（严格固定 4 个槽位，未配置槽位保持 null）
 */
export function readConfig(): Array<ModelSlot | null> {
  const empty: Array<ModelSlot | null> = Array.from({ length: MAX_SLOTS }, () => null);
  try {
    if (!existsSync(CONFIG_FILE)) return empty;
    const raw = readFileSync(CONFIG_FILE, "utf-8");
    const cfg = JSON.parse(raw) as AutoModelConfig;
    if (!Array.isArray(cfg.models)) return empty;

    for (let i = 0; i < MAX_SLOTS; i++) {
      empty[i] = sanitizeSlot(cfg.models[i]);
    }
    return empty;
  } catch (err) {
    console.warn("[pi-auto-models] Failed to read auto-model.json, falling back to empty slots:", err);
    return empty;
  }
}

/**
 * 持久化 M1~M4 槽位配置
 */
export function writeConfig(models: Array<ModelSlot | null>): void {
  const normalized: Array<ModelSlot | null> = Array.from({ length: MAX_SLOTS }, (_, i) =>
    sanitizeSlot(models[i]),
  );
  safeWriteJsonSync(CONFIG_FILE, { models: normalized });
}