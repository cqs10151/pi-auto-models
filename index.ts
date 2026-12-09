/**
 * Auto Model Switch Extension
 * 顺应 Pi 生命周期的 4 槽位确定性自动降级、能力预检与干净续跑插件
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Container, Text, SelectList, type SelectItem, matchesKey, Key } from "@earendil-works/pi-tui";
import {
  type ThinkingLevel,
  type ModelSlot,
  MAX_SLOTS,
  VALID_THINKING_LEVELS,
  readConfig,
  writeConfig,
} from "./quota-data.ts";

type ErrorKind = "abort" | "auth" | "overflow" | "image_unsupported" | "quota" | "transient";

const RETRY_CUSTOM_TYPE = "auto-model-retry";
const BASE_RETRY_DELAY_MS = 1500;
const MAX_RETRY_DELAY_MS = 10000;
const CLEAR_SLOT_VALUE = "__CLEAR_SLOT__";

export default function (pi: ExtensionAPI) {
  let slots: Array<ModelSlot | null> = readConfig();

  // 状态机核心变量（会在 session_start / session_shutdown 彻底重置）
  let activeSlotIndex: number | null = null;       // 当前使用的槽位下标 (0..3)，外部手工模型为 null
  let lastSlotIndex: number = 0;                   // 记忆最后一次有效的槽位索引 (0..3)
  let isPluginSwitching: boolean = false;          // 标识是否为插件内部发起的切换
  let isFallbackInProgress: boolean = false;       // 降级与续跑互斥锁
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  // 单轮信号采集变量（仅采集，不抢跑切模型）
  let lastHttpStatus: number | null = null;
  let retryAfterMs: number = 0;
  let lastErrorMessage: string | null = null;
  let lastStopReason: string | null = null;
  let lastContextHadImage: boolean = false;

  // 单次用户指令周期内的熔断与避障状态
  let failoverAttempts: number = 0;
  const failedSlotsThisPrompt = new Set<number>();
  const exhaustedProviders = new Set<string>();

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
    exhaustedProviders.clear();
  }

  function resetAllRuntimeState() {
    clearRetryTimer();
    clearCapturedRunError();
    resetPromptFailureState();
    activeSlotIndex = null;
    lastSlotIndex = 0;
    isPluginSwitching = false;
    lastContextHadImage = false;
  }

  /**
   * 从 HTTP Header 解析 Retry-After 毫秒数（兼容 Headers 实例与大小写无关 Record）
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
   * 精准匹配注册表模型：优先严格匹配，仅在不存在时才做 :free 兜底，避免免费/付费版冲突
   */
  function findModelInRegistry(ctx: ExtensionContext, provider: string, modelId: string) {
    const pLower = provider.trim().toLowerCase();
    const mLower = modelId.trim().toLowerCase();

    const exact = ctx.modelRegistry.find(provider, modelId);
    if (exact) return exact;

    const available = ctx.modelRegistry.getAvailable();

    const exactCI = available.find(
      (m: { provider: string; id: string }) =>
        m.provider.toLowerCase() === pLower && m.id.toLowerCase() === mLower,
    );
    if (exactCI) {
      return ctx.modelRegistry.find(exactCI.provider, exactCI.id);
    }

    const strippedLower = mLower.replace(/:free$/i, "");
    const withFreeLower = `${strippedLower}:free`;
    const variant = available.find((m: { provider: string; id: string }) => {
      if (m.provider.toLowerCase() !== pLower) return false;
      const idLower = m.id.toLowerCase();
      return idLower === strippedLower || idLower === withFreeLower;
    });

    if (variant) {
      return ctx.modelRegistry.find(variant.provider, variant.id);
    }
    return null;
  }

  /**
   * 严格按 provider + modelId 匹配槽位（不再剥离 :free）
   */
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

  /**
   * 检测消息内容中是否包含图片多模态块
   */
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
    ctx.ui.setStatus("auto-model", ctx.ui.theme.fg("muted", `⚡ [Manual] ${label}`));
  }

  /**
   * 同步当前模型状态：如果仍匹配当前 activeSlotIndex（应对重复槽位场景）则保留游标，否则反查
   */
  function syncModelStatus(
    ctx: ExtensionContext,
    modelOverride?: { provider?: string; id?: string } | null,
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
        updateStatusBar(ctx, activeSlotIndex);
        return;
      }
    }

    const slotIdx = findSlotIndex(currentProvider, currentModelId);
    if (slotIdx !== -1) {
      activeSlotIndex = slotIdx;
      lastSlotIndex = slotIdx;
      updateStatusBar(ctx, slotIdx);
    } else {
      activeSlotIndex = null;
      updateStatusBar(ctx, null, currentModelId);
    }
  }

  /**
   * 切换底层模型并设置思考强度
   */
  async function setModelTo(ctx: ExtensionContext, slot: ModelSlot): Promise<boolean> {
    try {
      const model = findModelInRegistry(ctx, slot.provider, slot.model);
      if (!model) {
        console.warn(`[pi-auto-models] Model not found in registry: ${slot.provider}/${slot.model}`);
        return false;
      }
      const ok = await pi.setModel(model);
      if (ok === false) return false;
      try {
        pi.setThinkingLevel(slot.thinking);
      } catch (err) {
        console.warn("[pi-auto-models] Failed to set thinking level:", err);
      }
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
   * 精准错误分类器：防误杀（如 provision 不再命中 vision，429 TPM 不再命中 overflow）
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

    if (
      status === 401 ||
      status === 403 ||
      /(?:http|status|code|error)\s*[:=]?\s*(401|403)\b/i.test(msg) ||
      /\b(unauthorized|forbidden|invalid api key|invalid_api_key|authentication failed)\b/i.test(msg)
    ) {
      return "auth";
    }

    if (
      status === 402 ||
      /(?:http|status|code|error)\s*[:=]?\s*402\b/i.test(msg) ||
      /\b(insufficient_quota|insufficient balance|quota exceeded|out of credit|credit balance is too low)\b/i.test(
        msg,
      )
    ) {
      return "quota";
    }

    // 429 限流明确不归为上下文超限，哪怕报错正文里出现 input_tokens (TPM)
    if (
      status !== 429 &&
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

    return "transient";
  }

  /**
   * 使用 Pi 原生 sendMessage 真正自动续跑
   */
  function triggerAutoContinue(ctx: ExtensionContext, slotIndex: number, modelName: string) {
    try {
      if (!ctx.isIdle()) {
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
   * 仅在 agent_settled（Pi 内置重试与原生压缩彻底停稳后）执行单次决策与降级
   */
  async function handleSettledFailure(ctx: ExtensionContext) {
    if (isFallbackInProgress) return;

    const kind = classifyError(lastHttpStatus, lastErrorMessage, lastStopReason);

    if (kind === "abort") {
      clearRetryTimer();
      clearCapturedRunError();
      return;
    }

    if (kind === "auth") {
      clearCapturedRunError();
      ctx.ui.notify("[pi-auto-models] 鉴权失败 (401/403)，已停止自动切换，请检查 API Key", "error");
      return;
    }

    // 同步磁盘最新配置并校准 activeSlotIndex 游标
    slots = readConfig();
    syncModelStatus(ctx);

    const configuredCount = slots.filter((s): s is ModelSlot => s !== null).length;
    if (configuredCount === 0) {
      clearCapturedRunError();
      return;
    }

    // 标记当前失败槽位，避免在 3 槽位等非满槽配置下回绕复试已经失败的 M1
    if (activeSlotIndex !== null) {
      failedSlotsThisPrompt.add(activeSlotIndex);
    }

    if (failoverAttempts >= configuredCount) {
      clearCapturedRunError();
      ctx.ui.notify(
        "[pi-auto-models] 本轮降级链中所有可用槽位均已尝试失败，已熔断停止，请检查渠道状态或执行 /compact",
        "error",
      );
      return;
    }

    const currentProvider = ctx.model?.provider;
    const currentModelId = ctx.model?.id;
    const currentContextWindow = ctx.model?.contextWindow ?? 0;

    if (kind === "quota" && currentProvider) {
      exhaustedProviders.add(currentProvider.trim().toLowerCase());
    }

    const requireImage = kind === "image_unsupported" || lastContextHadImage;
    const reasonText = lastErrorMessage || (lastHttpStatus ? `HTTP ${lastHttpStatus}` : "未知异常");

    const startIndex =
      activeSlotIndex !== null
        ? (activeSlotIndex + 1) % MAX_SLOTS
        : (lastSlotIndex + 1) % MAX_SLOTS;

    isFallbackInProgress = true;
    let timerScheduled = false;

    try {
      for (let step = 0; step < MAX_SLOTS; step++) {
        const targetIndex = (startIndex + step) % MAX_SLOTS;
        const targetSlot = slots[targetIndex];
        if (!targetSlot) continue;

        // 避障 1：绝不回头复试本轮已经失败过的槽位
        if (failedSlotsThisPrompt.has(targetIndex)) {
          continue;
        }

        // 避障 2：绝不切回刚刚报错的同一模型
        if (isSameModel(targetSlot.provider, targetSlot.model, currentProvider, currentModelId)) {
          continue;
        }

        // 避障 3：额度/欠费类错误，跳过同一个已耗尽 Provider 下的其他模型
        if (exhaustedProviders.has(targetSlot.provider.trim().toLowerCase())) {
          continue;
        }

        const regModel = findModelInRegistry(ctx, targetSlot.provider, targetSlot.model);
        if (!regModel) continue;

        // 避障 4：上下文含图片或报多模态不兼容时，过滤纯文本槽位（如 glm-5.3 / deepseek-v4-pro）
        if (requireImage && !regModel.input?.includes("image")) {
          continue;
        }

        // 避障 5：上下文超限类错误，仅允许切换到上下文窗口更大的槽位
        if (kind === "overflow" && (regModel.contextWindow ?? 0) <= currentContextWindow) {
          continue;
        }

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
      } else {
        ctx.ui.notify("[pi-auto-models] 降级链中暂无可用的替代槽位，请检查 /auto-model 配置", "error");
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
    syncModelStatus(ctx);
  });

  pi.on("session_shutdown", async () => {
    resetAllRuntimeState();
  });

  // 用户通过 /model、Ctrl+P 或会话恢复手动切换模型时：立即取消待发重试并同步状态栏
  pi.on("model_select", async (event, ctx) => {
    if (!isPluginSwitching) {
      clearRetryTimer();
      clearCapturedRunError();
    }
    syncModelStatus(ctx, event.model);
  });

  // 仅当用户主动输入（非扩展触发的续跑）时，取消待发重试并重置本轮熔断计数
  pi.on("input", async (event) => {
    if (event.source !== "extension") {
      clearRetryTimer();
      clearCapturedRunError();
      resetPromptFailureState();
    }
  });

  // 每次 agent 运行开始前重置单次运行状态（保留同一次恢复链路的熔断计数）
  pi.on("agent_start", async (_event, ctx) => {
    clearCapturedRunError();
    lastContextHadImage = false;
    syncModelStatus(ctx);
  });

  // 上下文清洗：剥离失败的错误 assistant 残骸与历史残留续跑提示，并探测是否含图片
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

  // 只读采集 HTTP 状态与 Retry-After，绝不在此处抢跑切模型
  pi.on("after_provider_response", async (event) => {
    lastHttpStatus = event.status;
    if (event.status === 429 || event.status >= 500) {
      retryAfterMs = parseRetryAfterMs(event.headers);
    } else if (event.status >= 200 && event.status < 300) {
      retryAfterMs = 0;
    }
  });

  // 采集流结束时的最终成功/失败状态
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

  // 唯一降级决策点：Pi 内置重试与自动压缩全部结束且仍失败时才接管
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

  // ── /auto-model 交互式配置命令 ──
  pi.registerCommand("auto-model", {
    description: "配置 4 级模型自动降级链条",
    handler: async (_args, ctx) => {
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
                description: "请先在 models.json 配置并激活至少一个模型",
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
        slots[targetIndex] = null;
        writeConfig(slots);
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

      const [provider, ...rest] = chosenModel.split("/");
      const modelId = rest.join("/");

      slots[targetIndex] = {
        provider,
        model: modelId,
        thinking: thinking as ThinkingLevel,
      };

      writeConfig(slots);
      ctx.ui.notify(`Slot ${targetIndex + 1} 已更新为 ${chosenModel} (${thinking})`, "info");

      if (activeSlotIndex === targetIndex) {
        await switchModelSlot(ctx, targetIndex, slots[targetIndex]!);
      } else {
        syncModelStatus(ctx);
      }
    },
  });
}