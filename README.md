### 1. 简洁版 `README.md`

将以下内容保存为 `E:\vs\pi-auto-models\README.md`：

```markdown
# pi-auto-models

适用于 **Pi Coding Agent**（`@earendil-works/pi-coding-agent`）的 4 槽位模型自动降级与续跑扩展。

当主模型遇到限流（429）、服务端异常（5xx）或特定不可用状态时，插件会在 Pi 内置重试与原生压缩流程彻底结束后安全接管，自动切换至下一个兼容槽位并清理失败残骸后继续当前任务。

## 核心特性

- **4 槽位降级链（M1 → M4）**：通过 `/auto-model` 交互式配置 `Primary` 与 3 级 `Fallback` 槽位及各自的 `thinking` 级别，配置自动持久化至 `~/.pi/agent/auto-model.json`。
- **顺应 Pi 原生生命周期**：仅在 `agent_settled` 阶段执行切换决策，不与 Pi 内置指数退避重试及自动压缩竞争。
- **智能错误分类与能力预检**：
  - `401 / 403` 鉴权失败或用户主动中断：直接停止，不盲目切换。
  - `429 / 5xx` 等瞬时故障：按槽位顺推切换，尊重服务端 `Retry-After` 响应头并自动续跑。
  - **上下文超限**：仅切换至 `contextWindow` 严格更大的槽位；若无更大窗口则熔断并提示执行 `/compact`。
  - **多模态感知**：当对话上下文包含图片时，自动跳过仅支持纯文本的槽位。
  - `402` / 额度耗尽：跳过同一 Provider 下的其他模型，避免同渠道连坐。
  - **单轮熔断防死循环**：记录本轮已失败槽位，所有可用槽位试错完毕后自动熔断停止。
- **无痕续跑与手工优先**：
  - 使用 `pi.sendMessage(..., { triggerTurn: true })` 自动续跑，并在 `context` 阶段自动剔除上一轮失败的错误消息残骸。
  - 支持随时使用 `/model` 手工切到任意外部模型，底部状态栏实时显示 `⚡ [M1..M4]` 或 `⚡ [Manual]`，手动切模型会立即取消待发的自动续跑。

## 安装

### 通过 GitHub 安装（推荐）

```bash
pi install git:github.com/cqs10151/pi-auto-models
```

### 本地开发安装

```bash
pi install E:\vs\pi-auto-models
```

安装后重启 Pi，或在 Pi 中执行 `/reload` 即可生效。

## 使用方法

1. 在 Pi 中运行命令：
   ```text
   /auto-model
   ```
2. 依次选择槽位（Model 1 ~ Model 4）、对应模型（支持输入关键词过滤或清空槽位）以及 Thinking Level。
3. 正常使用 Pi 对话即可：
   - 底部状态栏显示 `⚡ [M1] <模型名>` 表示当前处于主槽位。
   - 发生故障自动降级后，状态栏会切换为 `⚡ [M2..M4] <模型名>` 并自动继续回复。
   - 如需临时改用其他模型，直接用 `/model` 切换，状态栏会变为 `⚡ [Manual] <模型名>`。

## 配置文件

槽位配置保存在 `~/.pi/agent/auto-model.json`（由插件自动管理）：

```json
{
  "models": [
    { "provider": "tencent-tokenhub", "model": "kimi-k3.1-pro", "thinking": "high" },
    { "provider": "tencent-tokenhub", "model": "glm-5.3-flash", "thinking": "medium" },
    { "provider": "antling", "model": "Ling-3.2-flash", "thinking": "high" },
    null
  ]
}
```

## License

MIT