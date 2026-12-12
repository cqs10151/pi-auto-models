/**
 * Auto Model Switch Extension
 * 顺应 Pi 生命周期的 4 槽位确定性自动降级、能力预检、热重载与干净续跑插件
 * Compatible with Windows 11 & Linux
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Container, Text, SelectList, type SelectItem, matchesKey, Key } from "@earendil-works/pi-tui";
import {
  type ThinkingLevel,
  type ModelSlot,
  MAX_SLOTS,
  VALID_THINKING_LEVELS,
  getConfigMtimeMs,
  readConfig,
  tryReadConfig,
  writeConfig,
} from "./quota-data.ts";

type ErrorKind =
  | "abort"
  | "auth_provider"
  | "model_unavailable"
  | "overflow"
  | "image_unsupported"
  | "thinking_unsupported"
  | "quota"
  | "transient";

const RETRY_CUSTOM_TYPE = "auto-model-retry";
const BASE_RETRY_DELAY_MS = 1500;
const MAX_RETRY_DELAY_MS = 10000;
const PROVIDER_COOLDOWN_MS = 30 * 60 * 1000; // 日额度耗尽 / 401 鉴权失效平台冷却 30 分钟
const IDLE_WAIT_STEP_MS = 300;
const MAX_IDLE_WAIT_RETRIES = 3;
const CLEAR_SLOT_VALUE = "__CLEAR_SLOT__";

export default function (pi: ExtensionAPI) {
  let slots: Array<ModelSlot | null> = readConfig();
  let lastConfigMtimeMs: number = getConfigMtimeMs();

  // 状态机核心变量（会在 session_start / session_shutdown 彻底重置）
  let activeSlotIndex: number | null = null;
  let lastSlotIndex: number = 0;
  let isManualOverride: boolean = false;         // 区分“用户主动选外部模型”与“配置刷新脱离旧槽位”
  let isPluginSwitching: boolean = false;
  let isFallbackInProgress: boolean = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  // 单轮信号采集变量（仅采集，不抢跑切模型）
  let lastHttpStatus: number | null = null;
  let retryAfterMs: number = 0;
  let lastErrorMessage: string | null = null;
  let lastStopReason: string | null = null;
  let lastContextHadImage: boolean = false;

  // 单次用户指令周期内的熔断状态
  let failoverAttempts: number = 0;
  const failedSlotsThisPrompt = new Set<number>();

  // 会话级避障状态：平台冷却表、403/404 死链模型集合、thinking 降级模型集合
  const sessionExhaustedProviders = new Map<string, number>();
  const sessionDeadModels = new Set<string>();
  const thinkingDowngradedModels = new Set<string>();

  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    isFallbackInProgress = false;
  }

  function clearCapturedRunError() {
    lastHttpStatus = null;
    retryAfterMs = 0;
    lastErrorMessage = null;
    lastStopReason = null;
  }

  function resetPromptFailureState() {
    failoverAttempts = 0;
    failedSlotsThisPrompt.clear();
  }

  function clearSessionCaches() {
    sessionExhaustedProviders.clear();
    sessionDeadModels.clear();
    thinkingDowngradedModels.clear();
  }

  function resetAllRuntimeState() {
    clearRetryTimer();
    clearCapturedRunError();
    resetPromptFailureState();
    clearSessionCaches();
    activeSlotIndex = null;
    lastSlotIndex = 0;
    isManualOverride = false;
    isPluginSwitching = false;
    lastContextHadImage = false;
  }

  function isProviderExhausted(provider?: string): boolean {
    if (!provider) return false;
    const key = provider.trim().toLowerCase();
    const until = sessionExhaustedProviders.get(key);
    if (!until) return false;
    if (Date.now() >= until) {
      sessionExhaustedProviders.delete(key);
      return false;
    }
    return true;
  }

  function markProviderExhausted(provider?: string) {
    if (!provider) return;
    sessionExhaustedProviders.set(
      provider.trim().toLowerCase(),
      Date.now() + PROVIDER_COOLDOWN_MS,
    );
  }

  function modelKey(provider?: string, modelId?: string): string {
    if (!provider || !modelId) return "";
    return `${provider.trim().toLowerCase()}/${modelId.trim().toLowerCase()}`;
  }

  /**
   * 从 HTTP Header 解析 Retry-After 毫秒数
   */
  function parseRetryAfterMs(headers?: unknown): number {
    if (!headers || typeof headers !== "object") return 0;

    let raw: string | null | undefined;
    const maybeHeaders = headers as { get?: (name: string) => string | null };
    if (typeof maybeHeaders.get === "function") {
      raw = maybeHeaders.get("retry-after");
    } else {
      for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
        if (k.toLowerCase() === "retry-after" && typeof v === "string") {
          raw = v;
          break;
        }
      }
    }

    if (!raw) return 0;

    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(Math.ceil(seconds * 1000), MAX_RETRY_DELAY_MS);
    }

    const targetTime = Date.parse(raw);
    if (!Number.isNaN(targetTime)) {
      const diff = targetTime - Date.now();
      if (diff > 0) return Math.min(diff, MAX_RETRY_DELAY_MS);
    }
    return 0;
  }

  /**
   * 仅从已鉴权可用模型集合 (getAvailable) 中检索，杜绝切到无 Key 的幽灵目录模型
   */
  function findModelInRegistry(ctx: ExtensionContext, provider: string, modelId: string) {
    const pRaw = provider.trim();
    const mRaw = modelId.trim();
    const pLower = pRaw.toLowerCase();
    const mLower = mRaw.toLowerCase();

    const available = ctx.modelRegistry.getAvailable();

    const exact = available.find(
      (m: { provider: string; id: string }) => m.provider === pRaw && m.id === mRaw,
    );
    if (exact) return exact;

    const exactCI = available.find(
      (m: { provider: string; id: string }) =>
        m.provider.toLowerCase() === pLower && m.id.toLowerCase() === mLower,
    );
    if (exactCI) return exactCI;

    const strippedLower = mLower.replace(/:free$/i, "");
    const withFreeLower = `${strippedLower}:free`;
    const variant = available.find((m: { provider: string; id: string }) => {
      if (m.provider.toLowerCase() !== pLower) return false;
      const idLower = m.id.toLowerCase();
      return idLower === strippedLower || idLower === withFreeLower;
    });

    return variant ?? null;
  }

  function findSlotIndex(provider?: string, modelId?: string): number {
    if (!provider || !modelId) return -1;
    const p = provider.trim().toLowerCase();
    const m = modelId.trim().toLowerCase();

    return slots.findIndex((s) => {
      if (!s) return false;
      return s.provider.trim().toLowerCase() === p && s.model.trim().toLowerCase() === m;
    });
  }

  function isSameModel(
    providerA?: string,
    modelA?: string,
    providerB?: string,
    modelB?: string,
  ): boolean {
    if (!providerA || !modelA || !providerB || !modelB) return false;
    return (
      providerA.trim().toLowerCase() === providerB.trim().toLowerCase() &&
      modelA.trim().toLowerCase() === modelB.trim().toLowerCase()
    );
  }

  function messageHasImage(msg: unknown): boolean {
    if (!msg || typeof msg !== "object") return false;
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) return false;
    return content.some(
      (part) => Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "image"),
    );
  }

  function updateStatusBar(ctx: ExtensionContext, slotIdx: number | null, fallbackLabel?: string) {
    if (slotIdx !== null && slots[slotIdx]) {
      const slot = slots[slotIdx]!;
      ctx.ui.setStatus(
        "auto-model",
        ctx.ui.theme.fg(slotIdx === 0 ? "success" : "warning", `⚡ [M${slotIdx + 1}] ${slot.model}`),
      );
      return;
    }

    const label = fallbackLabel || ctx.model?.id || "None";
    const prefix = isManualOverride ? "Manual" : "Unmapped";
    ctx.ui.setStatus("auto-model", ctx.ui.theme.fg("muted", `⚡ [${prefix}] ${label}`));
  }

  function applySlotThinkingLevel(slot: ModelSlot) {
    const k = modelKey(slot.provider, slot.model);
    const effectiveThinking: ThinkingLevel = thinkingDowngradedModels.has(k) ? "off" : slot.thinking;
    try {
      pi.setThinkingLevel(effectiveThinking);
    } catch (err) {
      console.warn("[pi-auto-models] Failed to set thinking level:", err);
    }
  }

  function syncModelStatus(
    ctx: ExtensionContext,
    modelOverride?: { provider?: string; id?: string } | null,
    userInitiated: boolean = false,
  ) {
    if (isPluginSwitching) return;

    const currentProvider = modelOverride?.provider ?? ctx.model?.provider;
    const currentModelId = modelOverride?.id ?? ctx.model?.id;
    if (!currentProvider || !currentModelId) {
      activeSlotIndex = null;
      updateStatusBar(ctx, null, "No Model");
      return;
    }

    if (activeSlotIndex !== null) {
      const activeSlot = slots[activeSlotIndex];
      if (activeSlot && isSameModel(activeSlot.provider, activeSlot.model, currentProvider, currentModelId)) {
        lastSlotIndex = activeSlotIndex;
        isManualOverride = false;
        updateStatusBar(ctx, activeSlotIndex);
        return;
      }
    }

    const slotIdx = findSlotIndex(currentProvider, currentModelId);
    if (slotIdx !== -1) {
      activeSlotIndex = slotIdx;
      lastSlotIndex = slotIdx;
      isManualOverride = false;
      updateStatusBar(ctx, slotIdx);
    } else {
      activeSlotIndex = null;
      if (userInitiated) {
        isManualOverride = true;
      }
      updateStatusBar(ctx, null, currentModelId);
    }
  }

  async function setModelTo(ctx: ExtensionContext, slot: ModelSlot): Promise<boolean> {
    try {
      const model = findModelInRegistry(ctx, slot.provider, slot.model);
      if (!model) {
        console.warn(`[pi-auto-models] Model not found in available registry: ${slot.provider}/${slot.model}`);
        return false;
      }
      const ok = await pi.setModel(model);
      if (ok === false) return false;
      applySlotThinkingLevel(slot);
      return true;
    } catch (e) {
      console.error("[pi-auto-models] setModelTo error:", e);
      return false;
    }
  }

  async function switchModelSlot(
    ctx: ExtensionContext,
    index: number,
    slot: ModelSlot,
    notifyMsg?: { text: string; level: "info" | "warning" | "error" },
  ): Promise<boolean> {
    isPluginSwitching = true;
    try {
      const ok = await setModelTo(ctx, slot);
      if (!ok) return false;

      activeSlotIndex = index;
      lastSlotIndex = index;
      isManualOverride = false;
      updateStatusBar(ctx, index);

      if (notifyMsg) {
        ctx.ui.notify(notifyMsg.text, notifyMsg.level);
      }
      return true;
    } finally {
      isPluginSwitching = false;
    }
  }

  /**
   * 尝试对齐到第一个可用的健康主槽位（跳过冷却平台与 403/404 死链模型）
   */
  async function alignToPrimarySlot(ctx: ExtensionContext, reason?: string): Promise<boolean> {
    for (let i = 0; i < MAX_SLOTS; i++) {
      const slot = slots[i];
      if (!slot) continue;
      if (isProviderExhausted(slot.provider)) continue;
      if (sessionDeadModels.has(modelKey(slot.provider, slot.model))) continue;

      const ok = await switchModelSlot(
        ctx,
        i,
        slot,
        reason
          ? { text: `${reason} -> [M${i + 1}] ${slot.model}`, level: "info" }
          : undefined,
      );
      if (ok) return true;
    }
    return false;
  }

  /**
   * 检查磁盘配置是否已更新，若读到半截/截断文件则保留旧配置不推进 mtime
   */
  async function hotReloadIfChanged(ctx: ExtensionContext, reasonPrefix: string): Promise<boolean> {
    const diskMtime = getConfigMtimeMs();
    if (
      diskMtime <= 0 ||
      diskMtime === lastConfigMtimeMs ||
      failoverAttempts > 0 ||
      isManualOverride ||
      isFallbackInProgress
    ) {
      return false;
    }

    const nextSlots = tryReadConfig();
    if (!nextSlots) {
      return false;
    }

    lastConfigMtimeMs = diskMtime;
    slots = nextSlots;
    clearSessionCaches();
    resetPromptFailureState();

    const aligned = await alignToPrimarySlot(ctx, reasonPrefix);
    if (!aligned) {
      syncModelStatus(ctx);
    }
    return true;
  }

  /**
   * 精准错误分类器
   */
  function classifyError(
    status: number | null,
    errorMessage: string | null,
    stopReason: string | null,
  ): ErrorKind {
    const msg = errorMessage || "";

    if (
      stopReason === "aborted" ||
      /\b(abort|aborted|cancel|canceled|cancelled|interrupted|context canceled)\b/i.test(msg)
    ) {
      return "abort";
    }

    // 401 鉴权失败（整平台 Key 问题）
    if (
      status === 401 ||
      /(?:http|status|code|error)\s*[:=]?\s*401\b/i.test(msg) ||
      /\b(unauthorized|invalid api key|invalid_api_key|incorrect api key|authentication failed)\b/i.test(msg)
    ) {
      return "auth_provider";
    }

    // 403 / 404 模型无权或下架（多为单模型权限/端点问题，标记死链后继续切其他槽位）
    if (
      status === 403 ||
      status === 404 ||
      /(?:http|status|code|error)\s*[:=]?\s*(403|404)\b/i.test(msg) ||
      /\b(forbidden|model not found|does not exist|no endpoints found)\b/i.test(msg)
    ) {
      return "model_unavailable";
    }

    // 日额度/欠费级错误（明确不含 free-models-per-min 这类瞬时 RPM 限流）
    if (
      status === 402 ||
      /(?:http|status|code|error)\s*[:=]?\s*402\b/i.test(msg) ||
      /\b(insufficient_quota|insufficient balance|quota exceeded|out of credit|credit balance is too low|free-models-per-day|daily free|daily limit exceeded|billing hard limit|PackageExhausted|Arrearage)\b/i.test(
        msg,
      ) ||
      /\bneurons\b.*\b(limit|exceeded|exhausted|allocation)\b/i.test(msg)
    ) {
      return "quota";
    }

    // 伪 200 流内也可能带着 429 / rate limit 文字，必须显式排除后再判 overflow
    const looksLikeRateLimit = /\b429\b|rate.?limit|too many requests|tokens per min|\bTPM\b|\bRPM\b/i.test(msg);
    if (
      status !== 429 &&
      !looksLikeRateLimit &&
      (status === 413 ||
        /\b(maximum context|context length|context window|too many tokens|prompt is too long)\b/i.test(
          msg,
        ) ||
        /\bexceeds\b.*\b(context|max_tokens|token limit)\b/i.test(msg) ||
        /\binput_tokens\b.*\b(exceed|maximum|too large|limit)\b/i.test(msg))
    ) {
      return "overflow";
    }

    if (
      /\b(does not support|not support|unsupported|cannot process|invalid)\b.*\b(image|images|image_url|vision|multimodal)\b/i.test(
        msg,
      ) ||
      /\b(image|images|image_url|vision|multimodal)\b.*\b(not supported|unsupported)\b/i.test(msg)
    ) {
      return "image_unsupported";
    }

    if (
      /\b(reasoning_effort|reasoning|thinking|thinking_budget)\b.*\b(not supported|unsupported|unrecognized|invalid|unknown)\b/i.test(
        msg,
      ) ||
      /\b(unrecognized|unsupported|unknown)\b.*\b(reasoning_effort|reasoning|thinking)\b/i.test(msg)
    ) {
      return "thinking_unsupported";
    }

    return "transient";
  }

  /**
   * 稳妥触发续跑：若 !ctx.isIdle() 进行短暂退避等待，绝不静默丢弃
   */
  function triggerAutoContinue(
    ctx: ExtensionContext,
    slotIndex: number,
    modelName: string,
    idleRetryCount: number = 0,
  ) {
    try {
      if (!ctx.isIdle()) {
        if (idleRetryCount < MAX_IDLE_WAIT_RETRIES) {
          isFallbackInProgress = true;
          retryTimer = setTimeout(() => {
            retryTimer = null;
            isFallbackInProgress = false;
            triggerAutoContinue(ctx, slotIndex, modelName, idleRetryCount + 1);
          }, IDLE_WAIT_STEP_MS);
          return;
        }
        ctx.ui.notify(`[M${slotIndex + 1}] ${modelName} 已就绪，当前会话忙，请稍后手动发送继续`, "warning");
        return;
      }

      pi.sendMessage(
        {
          customType: RETRY_CUSTOM_TYPE,
          content:
            "The previous model request failed before completing. Continue directly and fulfill the user's latest request.",
          display: false,
        },
        { triggerTurn: true },
      );
    } catch (err) {
      console.error("[pi-auto-models] Failed to send auto-continue message:", err);
      ctx.ui.notify(`[M${slotIndex + 1}] ${modelName} 已就绪，自动续跑失败，请手动重试`, "warning");
    }
  }

  /**
   * 仅在 agent_settled 执行单次决策与降级
   */
  async function handleSettledFailure(ctx: ExtensionContext) {
    if (isFallbackInProgress) return;

    const kind = classifyError(lastHttpStatus, lastErrorMessage, lastStopReason);

    if (kind === "abort") {
      clearRetryTimer();
      clearCapturedRunError();
      return;
    }

    // 用户通过 /model 显式选择了槽位之外的模型：尊重手动覆盖，不强行抢回
    if (isManualOverride) {
      clearCapturedRunError();
      return;
    }

    const diskMtime = getConfigMtimeMs();
    const freshSlots = tryReadConfig();
    if (freshSlots) {
      slots = freshSlots;
      if (diskMtime > 0 && diskMtime !== lastConfigMtimeMs) {
        lastConfigMtimeMs = diskMtime;
        clearSessionCaches();
        failedSlotsThisPrompt.clear();
      }
    }
    syncModelStatus(ctx);

    const configuredCount = slots.filter((s): s is ModelSlot => s !== null).length;
    if (configuredCount === 0) {
      clearCapturedRunError();
      return;
    }

    const currentProvider = ctx.model?.provider;
    const currentModelId = ctx.model?.id;
    const currentContextWindow = ctx.model?.contextWindow ?? 0;
    const currKey = modelKey(currentProvider, currentModelId);

    // 400 thinking/reasoning 参数不兼容：当前槽位在本会话降级为 thinking=off 后原位自愈一次
    if (
      kind === "thinking_unsupported" &&
      activeSlotIndex !== null &&
      slots[activeSlotIndex] &&
      slots[activeSlotIndex]!.thinking !== "off" &&
      currKey &&
      !thinkingDowngradedModels.has(currKey)
    ) {
      thinkingDowngradedModels.add(currKey);
      const targetIdx = activeSlotIndex;
      const targetSlot = slots[targetIdx]!;
      isFallbackInProgress = true;
      const ok = await switchModelSlot(ctx, targetIdx, targetSlot, {
        text: `[M${targetIdx + 1}] ${targetSlot.model} 不支持 thinking 参数，已降级为 off 自动重试`,
        level: "warning",
      });
      if (ok) {
        clearCapturedRunError();
        retryTimer = setTimeout(() => {
          retryTimer = null;
          isFallbackInProgress = false;
          triggerAutoContinue(ctx, targetIdx, targetSlot.model);
        }, BASE_RETRY_DELAY_MS);
        return;
      }
      isFallbackInProgress = false;
    }

    if (activeSlotIndex !== null) {
      failedSlotsThisPrompt.add(activeSlotIndex);
    }

    if (kind === "auth_provider" && currentProvider) {
      markProviderExhausted(currentProvider);
      ctx.ui.notify(
        `[pi-auto-models] ${currentProvider} 鉴权失败 (401)，已冷却该平台并尝试切换其他渠道`,
        "warning",
      );
    } else if (kind === "quota" && currentProvider) {
      markProviderExhausted(currentProvider);
    } else if (kind === "model_unavailable" && currKey) {
      sessionDeadModels.add(currKey);
    }

    if (failoverAttempts >= configuredCount) {
      clearCapturedRunError();
      ctx.ui.notify(
        "[pi-auto-models] 本轮降级链中所有可用槽位均已尝试失败，已熔断停止，请检查 /auto-model status 或执行 /compact",
        "error",
      );
      return;
    }

    const requireImage = kind === "image_unsupported" || lastContextHadImage;
    const reasonText = lastErrorMessage || (lastHttpStatus ? `HTTP ${lastHttpStatus}` : "未知异常");
    const startIndex = activeSlotIndex !== null ? (activeSlotIndex + 1) % MAX_SLOTS : 0;

    isFallbackInProgress = true;
    let timerScheduled = false;

    try {
      for (let step = 0; step < MAX_SLOTS; step++) {
        const targetIndex = (startIndex + step) % MAX_SLOTS;
        const targetSlot = slots[targetIndex];
        if (!targetSlot) continue;

        if (failedSlotsThisPrompt.has(targetIndex)) continue;
        if (isSameModel(targetSlot.provider, targetSlot.model, currentProvider, currentModelId)) continue;
        if (isProviderExhausted(targetSlot.provider)) continue;
        if (sessionDeadModels.has(modelKey(targetSlot.provider, targetSlot.model))) continue;

        const regModel = findModelInRegistry(ctx, targetSlot.provider, targetSlot.model);
        if (!regModel) continue;

        if (requireImage && !regModel.input?.includes("image")) continue;
        if (kind === "overflow" && (regModel.contextWindow ?? 0) <= currentContextWindow) continue;

        const prevLabel = currentModelId || "当前模型";
        const ok = await switchModelSlot(ctx, targetIndex, targetSlot, {
          text: `[${prevLabel}] 异常 (${reasonText}) -> 已自动接管至 [M${targetIndex + 1}] ${targetSlot.model}`,
          level: "warning",
        });

        if (ok) {
          failoverAttempts++;
          const delayMs = Math.max(BASE_RETRY_DELAY_MS, retryAfterMs || 0);
          clearCapturedRunError();
          timerScheduled = true;

          retryTimer = setTimeout(() => {
            retryTimer = null;
            isFallbackInProgress = false;
            triggerAutoContinue(ctx, targetIndex, targetSlot.model);
          }, delayMs);
          return;
        }
      }

      clearCapturedRunError();
      if (kind === "overflow") {
        ctx.ui.notify(
          "[pi-auto-models] 上下文已超限，且降级链中没有更大上下文窗口的槽位，请执行 /compact 压缩后重试",
          "error",
        );
      } else if (requireImage) {
        ctx.ui.notify(
          "[pi-auto-models] 当前对话包含图片，但其余未失败槽位均不支持多模态图片输入",
          "error",
        );
      } else if (kind === "auth_provider") {
        ctx.ui.notify(
          "[pi-auto-models] 鉴权失败 (401)，且降级链中已无其他可用平台，请检查 API Key",
          "error",
        );
      } else {
        ctx.ui.notify("[pi-auto-models] 降级链中暂无可用的替代槽位，请检查 /auto-model status", "error");
      }
    } catch (err) {
      console.error("[pi-auto-models] handleSettledFailure error:", err);
      clearCapturedRunError();
    } finally {
      if (!timerScheduled) {
        isFallbackInProgress = false;
      }
    }
  }

  // ── 生命周期事件监听 ──

  pi.on("session_start", async (_event, ctx) => {
    resetAllRuntimeState();
    slots = readConfig();
    lastConfigMtimeMs = getConfigMtimeMs();

    const currentIdx = findSlotIndex(ctx.model?.provider, ctx.model?.id);
    if (currentIdx !== -1 && slots[currentIdx]) {
      syncModelStatus(ctx);
      applySlotThinkingLevel(slots[currentIdx]!);
      return;
    }

    const aligned = await alignToPrimarySlot(ctx, "[pi-auto-models] 已加载最新主槽位");
    if (!aligned) {
      syncModelStatus(ctx);
    }
  });

  pi.on("session_shutdown", async () => {
    resetAllRuntimeState();
  });

  pi.on("model_select", async (event, ctx) => {
    if (!isPluginSwitching) {
      clearRetryTimer();
      clearCapturedRunError();
      syncModelStatus(ctx, event.model, true);
    } else {
      syncModelStatus(ctx, event.model, false);
    }
  });

  // 在用户主动输入提交、Agent 尚未锁死模型之前提前检测配置热重载
  pi.on("input", async (event, ctx) => {
    if (event.source !== "extension") {
      clearRetryTimer();
      clearCapturedRunError();
      resetPromptFailureState();
      if (ctx && typeof ctx.isIdle === "function" && ctx.isIdle()) {
        await hotReloadIfChanged(ctx, "[pi-auto-models] 检测到配置更新，已热切换至");
      }
    }
  });

  pi.on("agent_start", async (_event, ctx) => {
    clearCapturedRunError();
    lastContextHadImage = false;
    await hotReloadIfChanged(ctx, "[pi-auto-models] 检测到配置更新，已热切换至");
    syncModelStatus(ctx);
  });

  pi.on("context", async (event) => {
    const msgs = event.messages;
    const lastIdx = msgs.length - 1;
    let changed = false;

    const cleaned = msgs.filter((m, idx) => {
      const anyMsg = m as {
        role?: string;
        stopReason?: string;
        errorMessage?: string;
        customType?: string;
      };

      if (anyMsg.role === "assistant" && (anyMsg.stopReason === "error" || Boolean(anyMsg.errorMessage))) {
        changed = true;
        return false;
      }

      if (anyMsg.role === "custom" && anyMsg.customType === RETRY_CUSTOM_TYPE && idx !== lastIdx) {
        changed = true;
        return false;
      }

      return true;
    });

    lastContextHadImage = cleaned.some((m) => messageHasImage(m));
    return changed ? { messages: cleaned } : undefined;
  });

  pi.on("after_provider_response", async (event) => {
    lastHttpStatus = event.status;
    if (event.status === 429 || event.status >= 500) {
      retryAfterMs = parseRetryAfterMs(event.headers);
    } else if (event.status >= 200 && event.status < 300) {
      retryAfterMs = 0;
    }
  });

  pi.on("message_end", async (event) => {
    if (event.message.role !== "assistant") return;

    const msg = event.message as { stopReason?: string; errorMessage?: string };
    if (!msg.errorMessage && msg.stopReason !== "error") {
      clearCapturedRunError();
      resetPromptFailureState();
      return;
    }

    lastStopReason = msg.stopReason || "error";
    lastErrorMessage = msg.errorMessage || (lastHttpStatus ? `HTTP ${lastHttpStatus}` : "Provider error");
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (event.aborted || lastStopReason === "aborted") {
      clearRetryTimer();
      clearCapturedRunError();
      return;
    }

    if (!lastErrorMessage && lastStopReason !== "error") {
      return;
    }

    await handleSettledFailure(ctx);
  });

  // ── /auto-model 命令（支持 reload / status 与交互菜单） ──
  pi.registerCommand("auto-model", {
    description: "配置 4 级模型自动降级链条 (支持 /auto-model reload | status)",
    handler: async (args, ctx) => {
      const subCmd = (args || "").trim().toLowerCase();

      if (subCmd === "reload") {
        clearRetryTimer();
        clearCapturedRunError();
        resetPromptFailureState();
        clearSessionCaches();
        isManualOverride = false;
        slots = readConfig();
        lastConfigMtimeMs = getConfigMtimeMs();

        const ok = await alignToPrimarySlot(ctx, "[pi-auto-models] 已重新加载并切至");
        if (!ok) {
          syncModelStatus(ctx);
          ctx.ui.notify("[pi-auto-models] 未找到可用的注册表模型，请执行 /auto-model status 检查", "warning");
        }
        return;
      }

      if (subCmd === "status") {
        slots = readConfig();
        const lines = slots.map((s, i) => {
          if (!s) return `M${i + 1}: (空)`;
          const reg = findModelInRegistry(ctx, s.provider, s.model);
          const k = modelKey(s.provider, s.model);
          const tags: string[] = [reg ? "已就绪" : "注册表未找到!"];
          if (isProviderExhausted(s.provider)) tags.push("平台冷却中");
          if (sessionDeadModels.has(k)) tags.push("403/404不可用");
          if (thinkingDowngradedModels.has(k)) tags.push("thinking已降级off");
          const active = activeSlotIndex === i ? " ◀ 当前" : "";
          return `M${i + 1}: ${s.provider}/${s.model} (${s.thinking}) [${tags.join(" / ")}]${active}`;
        });
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      slots = readConfig();
      const availableModels = ctx.modelRegistry.getAvailable();
      const baseModelItems: SelectItem[] = availableModels.map((m: { provider: string; id: string }) => ({
        value: `${m.provider}/${m.id}`,
        label: `${m.provider}/${m.id}`,
      }));

      // 1. 选择槽位
      const slotIndexStr = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
        const container = new Container();
        container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
        container.addChild(new Text(theme.fg("accent", theme.bold("Configure Fallback Chain (4 Slots)")), 1, 0));

        const items: SelectItem[] = [0, 1, 2, 3].map((i) => {
          const m = slots[i];
          return {
            value: String(i),
            label: `Model ${i + 1} (${i === 0 ? "Primary" : `Fallback ${i}`})`,
            description: m ? `${m.provider}/${m.model} [${m.thinking}]` : "(未配置 / Empty)",
          };
        });

        const list = new SelectList(items, MAX_SLOTS, {
          selectedPrefix: (t) => theme.fg("accent", t),
          selectedText: (t) => theme.fg("accent", t),
          description: (t) => theme.fg("muted", t),
          scrollInfo: (t) => theme.fg("dim", t),
          noMatch: (t) => theme.fg("warning", t),
        });
        list.onSelect = (item) => done(item.value);
        list.onCancel = () => done(null);
        container.addChild(list);
        container.addChild(new Text(theme.fg("dim", "↑↓ select slot • enter confirm • esc cancel"), 1, 0));
        container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
        return {
          render: (w) => container.render(w),
          invalidate: () => container.invalidate(),
          handleInput: (data) => {
            list.handleInput(data);
            tui.requestRender();
          },
        };
      });

      if (slotIndexStr === null) return;
      const targetIndex = parseInt(slotIndexStr, 10);

      const modelItems: SelectItem[] = slots[targetIndex]
        ? [
            {
              value: CLEAR_SLOT_VALUE,
              label: "(清空此槽位 / Clear Slot)",
              description: "将该槽位设为未配置",
            },
            ...baseModelItems,
          ]
        : baseModelItems.length > 0
          ? baseModelItems
          : [
              {
                value: "",
                label: "无可用模型",
                description: "请先在 models.json 或内置认证中配置至少一个模型",
              },
            ];

      // 2. 选择模型（含安全输入过滤）
      const chosenModel = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
        let filter = "";
        const fzfMatch = (text: string, pattern: string): number => {
          if (!pattern) return 1;
          const lower = text.toLowerCase();
          const p = pattern.toLowerCase();
          let j = 0;
          for (let i = 0; i < lower.length && j < p.length; i++) {
            if (lower[i] === p[j]) j++;
          }
          return j === p.length ? 1 : 0;
        };

        const container = new Container();
        container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
        const titleText = new Text("", 1, 0);
        const updateTitle = () => {
          const searchHint = filter
            ? theme.fg("accent", ` ❯ ${filter}`)
            : theme.fg("dim", " (type to search, Ctrl+U to clear)");
          titleText.setText(
            theme.fg("accent", theme.bold(`Select Model for Slot ${targetIndex + 1}`)) + searchHint,
          );
        };
        updateTitle();
        container.addChild(titleText);

        const selectTheme = {
          selectedPrefix: (t: string) => theme.fg("accent", t),
          selectedText: (t: string) => theme.fg("accent", t),
          description: (t: string) => theme.fg("muted", t),
          scrollInfo: (t: string) => theme.fg("dim", t),
          noMatch: (t: string) => theme.fg("warning", t),
        };

        let list = new SelectList(modelItems, Math.max(1, Math.min(modelItems.length, 12)), selectTheme);
        list.onSelect = (item) => {
          if (item.value) done(item.value);
        };
        list.onCancel = () => done(null);
        container.addChild(list);
        const helpText = new Text(
          theme.fg("dim", "↑↓ select • type to search • enter confirm • esc cancel"),
          1,
          0,
        );
        container.addChild(helpText);
        const bottomBorder = new DynamicBorder((s: string) => theme.fg("accent", s));
        container.addChild(bottomBorder);

        const rebuildList = () => {
          const filtered = filter ? modelItems.filter((item) => fzfMatch(item.label, filter)) : modelItems;
          container.removeChild(list);
          container.removeChild(helpText);
          container.removeChild(bottomBorder);

          const displayItems =
            filtered.length > 0
              ? filtered
              : [{ value: "", label: "无匹配模型", description: "按 Backspace 或 Ctrl+U 修改检索词" }];

          list = new SelectList(displayItems, Math.max(1, Math.min(displayItems.length, 12)), selectTheme);
          list.onSelect = (item) => {
            if (item.value) done(item.value);
          };
          list.onCancel = () => done(null);
          container.addChild(list);
          container.addChild(helpText);
          container.addChild(bottomBorder);
          container.invalidate();
        };

        return {
          render: (w) => container.render(w),
          invalidate: () => container.invalidate(),
          handleInput: (data) => {
            if (matchesKey(data, Key.backspace) || data === "\x7f" || data === "\b") {
              if (filter.length > 0) {
                filter = filter.slice(0, -1);
                updateTitle();
                rebuildList();
              }
            } else if (data === "\x15") {
              if (filter.length > 0) {
                filter = "";
                updateTitle();
                rebuildList();
              }
            } else if (
              !data.startsWith("\x1b") &&
              !matchesKey(data, Key.enter) &&
              !matchesKey(data, Key.tab) &&
              !matchesKey(data, Key.escape)
            ) {
              const printable = data.replace(/[\x00-\x1f\x7f]/g, "");
              if (printable.length > 0) {
                filter += printable;
                updateTitle();
                rebuildList();
              } else {
                list.handleInput(data);
              }
            } else {
              list.handleInput(data);
            }
            tui.requestRender();
          },
        };
      });

      if (!chosenModel) return;

      if (chosenModel === CLEAR_SLOT_VALUE) {
        clearRetryTimer();
        clearCapturedRunError();
        resetPromptFailureState();

        slots[targetIndex] = null;
        writeConfig(slots);
        lastConfigMtimeMs = getConfigMtimeMs();
        if (activeSlotIndex === targetIndex) {
          activeSlotIndex = null;
        }
        syncModelStatus(ctx);
        ctx.ui.notify(`Slot ${targetIndex + 1} 已清空`, "info");
        return;
      }

      // 3. 选择 Thinking Level
      const thinkingItems: SelectItem[] = VALID_THINKING_LEVELS.map((l) => ({ value: l, label: l }));
      const thinking = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
        const container = new Container();
        container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
        container.addChild(new Text(theme.fg("accent", theme.bold("Select Thinking Level")), 1, 0));
        const list = new SelectList(thinkingItems, 6, {
          selectedPrefix: (t) => theme.fg("accent", t),
          selectedText: (t) => theme.fg("accent", t),
          description: (t) => theme.fg("muted", t),
          scrollInfo: (t) => theme.fg("dim", t),
          noMatch: (t) => theme.fg("warning", t),
        });
        list.onSelect = (item) => done(item.value);
        list.onCancel = () => done(null);
        container.addChild(list);
        container.addChild(new Text(theme.fg("dim", "↑↓ select • enter confirm • esc cancel"), 1, 0));
        container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
        return {
          render: (w) => container.render(w),
          invalidate: () => container.invalidate(),
          handleInput: (data) => {
            list.handleInput(data);
            tui.requestRender();
          },
        };
      });

      if (!thinking) return;

      clearRetryTimer();
      clearCapturedRunError();
      resetPromptFailureState();

      const [provider, ...rest] = chosenModel.split("/");
      const modelId = rest.join("/");
      const k = modelKey(provider, modelId);

      slots[targetIndex] = {
        provider,
        model: modelId,
        thinking: thinking as ThinkingLevel,
      };

      writeConfig(slots);
      lastConfigMtimeMs = getConfigMtimeMs();
      thinkingDowngradedModels.delete(k);
      sessionDeadModels.delete(k);
      sessionExhaustedProviders.delete(provider.trim().toLowerCase());
      isManualOverride = false;
      ctx.ui.notify(`Slot ${targetIndex + 1} 已更新为 ${chosenModel} (${thinking})`, "info");

      if (activeSlotIndex === targetIndex || targetIndex === 0) {
        await switchModelSlot(ctx, targetIndex, slots[targetIndex]!);
      } else {
        syncModelStatus(ctx);
      }
    },
  });
}