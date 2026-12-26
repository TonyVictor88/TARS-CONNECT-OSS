# 可插拔大脑插件契约（BrainRegistry v1）

本文档说明如何为 **TARS-CONNECT** 开发、注册并切换新的大脑运行时插件（例如 **Codex**、**AGY**、**Claude CLI**、本地 **Ollama / vLLM** 或任意自定义 LLM 接口）。

## 设计原则

1. **零全局单例**：由服务入口 `server/index.ts` 创建唯一的 `BrainRegistry` 实例，内置提供方通过 `registerBuiltinBrains(registry)` 注册。
2. **不破坏冻结的 `PluginCtx`**：插件通过模块顶层导出 `registerBrains(registry)`（或 `default.registerBrains`）接入大脑注册表，**不修改**插件上下文的 9 成员冻结契约。
3. **归属隔离与卸载清理**：运行时传给插件的是 `registry.createPluginScopedView(pluginId)`。插件无法覆盖其他插件的大脑 ID，卸载或热重载失败时会自动清理该插件注册的全部大脑。
4. **零密钥泄露与沙箱边界**：
   - `GET /api/brains` 仅暴露元数据（`id` / `label` / `tier` / `capabilities` / `pluginId` / `active`），**永不**返回 API Key、令牌或环境变量。
   - Tier 2 CLI 大脑在聊天态必须以只读沙箱模式执行（例如 Codex 使用 `exec --sandbox read-only`，Gemini 使用 `--sandbox`）。

## 内置大脑 ID

| `id` | 等级 | 说明 |
|---|---|---|
| `openai-compat` | Tier 1 | 任意 OpenAI 兼容 API（含 Ollama / llama.cpp / vLLM） |
| `gemini-cli` | Tier 2 | Gemini CLI（只读沙箱） |
| `codex-cli` | Tier 2 | Codex CLI（`exec --sandbox read-only`） |
| `claude-cli` | Tier 2 | Claude CLI（`-p --permission-mode plan`） |

## 控制台 API

- `GET /api/brains`：列出所有已注册大脑及当前激活项 `activeBrainId`。
- `POST /api/brains/active`（经 `settings` 写门）：请求体 `{ brainId, model? }`，校验已注册后原子写入 `user-data/brain-selection.json`。
- `POST /api/brains/health`（经 `settings` 写门）：请求体 `{ brainId? }`，按需探测目标大脑健康状态。

## 最小插件骨架

### 1. `plugins/brain-codex/index.ts`

```ts
import type { BrainTurnRequest, BrainTurnResponse, IBrainRuntime } from '../../server/runtime/brain-contract.ts';
import { ExternalCliRuntime } from '../../server/runtime/builtin-brains.ts';

export const pageMeta = {
  title: 'Codex 大脑',
  sub: '可插拔 Codex CLI 推理后端（只读沙箱）',
  icon: 'terminal',
  stage: 'now',
  featureIds: [],
};

export function registerBrains(registry: { register: (factory: Record<string, unknown>) => () => void }) {
  registry.register({
    id: 'my-codex',
    label: 'Codex（自定义插件）',
    description: '基于本地 Codex CLI 的自定义封装',
    tier: 2,
    capabilities: {
      tier: 2,
      streaming: false,
      mcpTools: true,
      multimodalImage: false,
      kvPrefixSlotControl: false,
    },
    create: (cfg: Record<string, unknown> = {}): IBrainRuntime => new ExternalCliRuntime({
      id: 'my-codex',
      label: 'Codex（自定义插件）',
      preset: 'codex',
      command: typeof cfg.command === 'string' ? cfg.command : undefined,
    }),
  });
}

export default {
  async register(_ctx: unknown) {
    // 若无需额外 HTTP 路由，可留空
  },
};
```

### 2. `plugins/brain-agy/index.ts`

```ts
import type { BrainTurnRequest, BrainTurnResponse, IBrainRuntime } from '../../server/runtime/brain-contract.ts';

class AgyBrainRuntime implements IBrainRuntime {
  public readonly id = 'my-agy';
  public readonly label = 'AGY（自定义插件）';
  public readonly capabilities = Object.freeze({
    tier: 2 as const,
    streaming: false,
    mcpTools: true,
    multimodalImage: false,
    kvPrefixSlotControl: false,
  });

  async health(): Promise<{ ok: boolean; detail: string }> {
    return { ok: true, detail: 'ready' };
  }

  async generate(req: BrainTurnRequest): Promise<BrainTurnResponse> {
    // 在此调用 AGY 本地接口 / CLI / SDK，并遵守零写越权约束
    return {
      ok: true,
      text: `TODO: ${req.userText}`,
      model: req.model || 'agy',
    };
  }
}

export function registerBrains(registry: { register: (factory: Record<string, unknown>) => () => void }) {
  registry.register({
    id: 'my-agy',
    label: 'AGY（自定义插件）',
    tier: 2,
    capabilities: {
      tier: 2,
      streaming: false,
      mcpTools: true,
      multimodalImage: false,
      kvPrefixSlotControl: false,
    },
    create: () => new AgyBrainRuntime(),
  });
}

export default {
  async register(_ctx: unknown) {},
};
```

## 后续路线

- 当前 `plugins/chat` Lite 模式已接入 `BrainRegistry.dispatch(...)`。
- 下一阶段将让 `qq-bridge` 可选复用同一套 `BrainRegistry` / 适配器接口，从而在免装 DSH 的情况下直接运行完整的实体包 + 知识库 + 记忆。
