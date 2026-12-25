# 通用软件桥契约（Entity-First · v0.1）

> 目标：所有软件（QQ、Web、看屏、键鼠、语音、文件、CLI、未来新平台）通过同一套**极薄通用软件桥**接入 TARS，不再为每个软件各自维护名单、授权、路由和记忆。**单一实体连续性归 TARS 可恢复状态；协议细节留各适配器；模型进程可随时销毁重建。**

```mermaid
flowchart LR
    subgraph Apps["软件适配器（保留各自协议与回执）"]
        QQ["QQ Adapter (seq/补洞/引用/限流)"]
        WEB["Web / Lite 控制台"]
        OTHER["未来软件 / CLI / 设备"]
    end

    subgraph Bridge["通用软件桥（server/core/entity-bridge.ts · 纯逻辑零依赖）"]
        SAN["白名单信封重构 (sanitizePerceptionEvent)"]
        DISC["资源发现表 (DiscoveryRegistry · 仅元数据/去重/冷却/过期)"]
        GRANT["短期授权与撤销表 (GrantTable · 交集受众/单次消费/急停)"]
        FAST["短路径路由器 (routeEventFastPath · 0跳/1跳/规划)"]
    end

    subgraph Runtime["执行端（可随时销毁重建）"]
        T0["宿主直返 (0 LLM 调用)"]
        T1["本域直起草 (1 LLM 调用)"]
        T2["SuperAgent 规划 (跨软件长任务)"]
    end

    QQ & WEB & OTHER --> SAN
    SAN --> DISC
    SAN --> GRANT
    GRANT --> FAST
    FAST --> T0
    FAST --> T1
    FAST --> T2
```

## 不可破坏的四条不变量
1. **命名空间唯一**：所有资源键必须携带 `platform:accountId:kind:nativeId:gen`，防止跨平台同号串域与退群重入沿用旧批准。
2. **发现不等于准入**：未授权资源仅在受信管理端保留有时效的元数据候选项，**绝不缓存正文、绝不进主脑**。
3. **默认拒绝 + 受众交集**：未知动作、缺失身份、策略版本过期、急停激活一律 `deny`；读档（`.tars-save`）**不会**恢复已撤销权限或重复已发送外部动作。
4. **短路径压延迟**：状态查询/拒绝/发现 = **0 次**模型调用；普通已授权单域回复 = **1 次**生成；仅跨软件长任务才唤醒 `SuperAgent` 规划器。
5. **默认事件驱动，禁止无必要轮询**：资源发现、状态同步与权限申请优先挂接平台原生事件触发器（如 `group_increase` 入群通知、未准入元数据事件、手动 `/allow check`），默认不新增 `setInterval` 后台轮询以压低系统负担。
6. **单一准入真源**：所有下游 Agent / 编排宿主严禁再维护第二份群/私聊白名单，统一以接入桥（`:3100` / `GrantTable`）为唯一准入真源，彻底杜绝“上游放行、下游静默丢弃”的双头脑裂；会话分工统一分为 `master`（主人私聊+控制台）、`group`（一群一槽）、`external_private`（外部私聊一人一槽）、`task`（临时任务）。
7. **零硬编码环境判断（全动态配置源）**：业务代码与插件严禁写死群号、QQ 号、角色名/唤醒词正则或跨层双份环境清单；身份、白名单、唤醒词与投递目标全部从单一运行时配置源（桥端 `config.json` / `/api/status` / 人设配置）动态读取，缺失结构化事实时降级为中性值，绝不用文本正则硬猜。
8. **归一化单一实体闭环**：所有外部通道通过受众投影（`owner_private` / `group_public` / `external_private` / `console`）对齐同一套内核状态：`master` 单向发布非隐私主控口径（`ExecutiveDirective`），各通道共享按受众隔离的承诺账本（`EntityCommitment`），并在外发出口过 0ms 一致性硬仲裁闸（违背 `doNotSay` 即拦截）。

## 本期明确边界
- 同桌面且具备键鼠控制权的部署，**不承诺**防借手自批；扩大授权保留在独立受保护的管理端/离线配置。
- `qq-bridge` 不重写、不拆桥、**不升级为信息中枢**：它保持 QQ 协议适配器（Adapter）定位；信息中枢职责统一落在零 `qq-bridge` 依赖的 `server/core/entity-bridge.ts`（Hub），保证 `core` 包无桥可独立加载与单测。
