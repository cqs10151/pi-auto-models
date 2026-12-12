/**
 * Data layer: types, cross-platform symlink/hardlink-safe persistence & mtime tracking
 * Compatible with Windows 11 & Linux
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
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
 * 获取 auto-model.json 磁盘修改时间戳（跟随软链接读取真实目标文件）
 */
export function getConfigMtimeMs(): number {
  try {
    if (!existsSync(CONFIG_FILE)) return 0;
    return statSync(CONFIG_FILE).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * 兼容 Win11 / Linux 软链接与硬链接的安全写入：
 * - 软链接：解析到真实目标目录后原子替换（防止破坏软链接，也防止 Linux 跨挂载点 rename 报 EXDEV）
 * - 硬链接：原地覆写保留 inode 映射
 * - 异常清理：失败时自动清理残留 .tmp 文件
 */
function safeWriteJsonSync(filePath: string, data: unknown): void {
  const payload = JSON.stringify(data, null, 2);
  let tempPath: string | null = null;
  try {
    let targetPath = filePath;
    let isHardLink = false;

    try {
      const lst = lstatSync(filePath);
      if (lst.isSymbolicLink()) {
        try {
          targetPath = realpathSync(filePath);
        } catch {
          targetPath = resolve(dirname(filePath), readlinkSync(filePath));
        }
      } else if (lst.nlink > 1) {
        isHardLink = true;
      }
    } catch {
      // 目标文件尚不存在，按常规路径新建
    }

    mkdirSync(dirname(targetPath), { recursive: true });
    if (isHardLink) {
      writeFileSync(targetPath, payload, "utf-8");
      return;
    }

    tempPath = `${targetPath}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tempPath, payload, "utf-8");
    renameSync(tempPath, targetPath);
    tempPath = null;
  } catch (err) {
    if (tempPath) {
      try {
        unlinkSync(tempPath);
      } catch {
        // 忽略临时文件清理异常
      }
    }
    console.error("[pi-auto-models] Failed to write config:", err);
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
 * 安全尝试读取配置：
 * - 文件不存在 -> 返回全 null 的 4 槽位数组
 * - JSON 损坏 / 外部脚本正在截断写入 -> 返回 null（调用方保留旧内存配置）
 */
export function tryReadConfig(): Array<ModelSlot | null> | null {
  const empty: Array<ModelSlot | null> = Array.from({ length: MAX_SLOTS }, () => null);
  try {
    if (!existsSync(CONFIG_FILE)) return empty;
    const raw = readFileSync(CONFIG_FILE, "utf-8").replace(/^\uFEFF/, "");
    if (!raw.trim()) return null;
    const cfg = JSON.parse(raw) as AutoModelConfig;
    if (!Array.isArray(cfg.models)) return empty;

    for (let i = 0; i < MAX_SLOTS; i++) {
      empty[i] = sanitizeSlot(cfg.models[i]);
    }
    return empty;
  } catch (err) {
    console.warn("[pi-auto-models] Transient or invalid auto-model.json read:", err);
    return null;
  }
}

/**
 * 读取 M1~M4 槽位配置（严格固定 4 个槽位，解析失败时兜底返回空槽位）
 */
export function readConfig(): Array<ModelSlot | null> {
  return tryReadConfig() ?? Array.from({ length: MAX_SLOTS }, () => null);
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