# sub2api 阅读笔记（对标参考，不直接使用）

对象：`Wei-Shaw/sub2api` @ main（Go + ent + Vue，5102 个文件，46.8k stars，2026-11-30 更新）。
定位：一站式中转服务，Claude / OpenAI / Gemini / Grok 订阅统一接入，支持拼车共享、计费、支付、后台。

结论先说：**它比我们需要的重一个数量级，不采用；但它的"防掺水"与"指纹"两套机制值得照搬思路**。

## 1. 为什么不直接用

| 维度 | sub2api | 我们 |
|---|---|---|
| 语言/栈 | Go + ent ORM + PostgreSQL + Redis + Vue 管理台 + 插件系统 | Node 22 + node:sqlite + 零依赖单页面板（与 ClaudeGate 同栈） |
| 代码量 | backend 数千文件，单个 handler 文件上千行是常态 | 目标 ~60 个 ts 文件 |
| 面向 | 商业中转站（用户体系、分组、计费、支付、拼车配额、审计、多渠道矩阵） | 自用/小圈子号池 |
| 扩展 | ent schema + 迁移 + DTO/mapper 五处联动 | 直接建表，缺列补列 |
| 运维 | PG + Redis + 迁移文件 238 个 | 一个 SQLite 文件 |

抄它的**机制**，不抄它的**结构**。

## 2. 值得照搬的机制

### 2.1 上游模型实锤（核心，见 DESIGN §9.5）

| 机制 | 源码 | 要点 |
|---|---|---|
| 逐帧观察响应自报模型 | `service/upstream_response_model.go` | `upstreamResponseModelObserver`：终态事件优先，否则取首个声明；声明不一致标 conflict。OpenAI 读 `response.model`/`model`，Anthropic 读 `message.model`，Gemini 读 `modelVersion` |
| 实发 vs 自报比对 | 同上 `upstreamModelMismatch()` | 比的是 `sentModel`（映射后实发）而不是客户端请求名；空响应模型 → `nil`（未知，不误判） |
| 别名归一 | 同上 + `frontend/.../UsageTable.vue:isLikelyModelVariant` | 去 `-latest`、`-YYYY-MM-DD`、`-YYYYMMDD` 后相等 → 判为"变体"，黄色；否则"不匹配"，橙色。grok 另有 build-id 归一 |
| 数据模型 | `migrations/075`、`195` | `usage_logs.upstream_model`（075）+ `upstream_model_mismatch` 布尔 + 部分索引 `WHERE upstream_model_mismatch IS TRUE`（195，专供审计查询） |
| 计费可按响应模型 | `migrations/084/088` `channel_billing_model_source` | 通道级开关：账单按响应自报的模型算；声明冲突时回落基线模型 |
| 引擎指纹 | `pkg/openai/engine_fingerprint_signal.go` | 信号表 `header_exact / header_prefix / body_path`，AND 组合、行内 OR；默认只勾 `header_prefix: x-codex-`，注释写明"实测真 codex 约 98.8% 必带 `x-codex-window-id`" |
| 主动探活 | `service/channel_monitor_challenge.go` / `channel_monitor_checker.go` | 随机算术题 + few-shot 模板 + 抽整数比对；`max_tokens=50`；≥6s 记 degraded；HEAD ping 探连通；`replace` 自定义 body 模式则跳过 challenge |

关键取舍（原注释，值得抄）：
- 观察**不进入转发路径**，never affects the forwarding path；只有显式把计费源设成 response_model 时才影响账单。
- 响应模型为空时记 `NULL`（未知）而不是判错——避免老模型/新字段造成假阳性。
- mismatch 只做审计与告警，不自动封号。

### 2.2 会话/指纹

| 机制 | 源码 | 要点 |
|---|---|---|
| 粘性会话哈希 | `service/openai_sticky_compat.go` | `xxhash64(sessionID)` 16 hex 作主键，`sha256` 全 hex 作 legacy 键；读写双写 + 老键回退 + 计数器（迁移期不掉会话）。我们的实现只需要一层，但"主键格式变更时留老键回退"这点值得学 |
| turn-state 溯源 | `service/openai_codex_turn_state.go` | **最重要的一个**：上游在响应头铸造 `x-codex-turn-state`，客户端回带；记录"本会话的 blob 由哪个账号铸造"，出站发现是别的账号铸造的就剥掉。理由：跨账号回放是代理链独有、真 Codex 不会产生的矛盾信号。暂存头被 failover 丢弃时**不**落溯源表（否则污染后续判断） |
| 设备指纹收敛 | `service/openai_codex_fingerprint.go` | 四档 `off/device/session/full`，把 `installation_id` / `session_id` / `thread_id` 改写为账号级 seed 派生值；**body 的 `client_metadata` 与出站头必须共享同一份 ID**；failover 换号必须整体重算覆盖，杜绝残留 |
| 兼容路自动 prompt_cache_key | `service/openai_compat_prompt_cache_key.go` | 客户端（chat/anthropic 兼容口）不带 cache key 时，用 `model + effort + tools + system + first_user` 派生确定性 key，前缀 `compat_cc_`，保住跨请求缓存命中 |
| 客户端身份识别 | `pkg/openai/engine_fingerprint_signal.go` 同一张表 | 入站方向判"这请求是不是真 codex 客户端"（拼车/第三方脚本分流用） |

### 2.3 运维与错误归因

- **逐 attempt 的错误事件**：`dev-docs/upstream-error-proxy-attribution.md`——同账号重试与跨号 failover 每一次尝试都单独记一条，事件里带**当次**的 `proxy_id`/`proxy_name` 快照，
  不允许事后从 `accounts.proxy_id` 反推（"proxy 是事后证据会骗人"）。这条对我们 §5.4 的冷却判定很有用：日志要能还原"哪次尝试、走哪个出口、被谁拒"。
- **主动监控（v1）与被动监控（v2）并存**：v1 主动 challenge 探活；v2 从事后真实流量算可用率/错误分类。默认 v1，v2 显式开启（`docs/channel-monitor-v2-safe-defaults.md`）。我们第一版只做 v1 式探活 + 请求日志聚合，被动监控直接靠 request_logs 聚合即可。
- **模型清单固定账号**：`openspec/changes/codex-manifest-pinned-accounts`——分组可指定"从哪几个账号拉 `/models` 清单"，多账号并集合并 + ETag + 30s 新鲜/5min 陈旧的单飞缓存。我们 §10 的模型目录可以直接用"优先固定一个号拉，失败回退调度器"的简化版。

## 3. 明确不抄的

| 项 | 原因 |
|---|---|
| ent ORM + 238 个迁移 | 我们用 SQLite + 建表/补列 |
| 用户组/计费/支付/拼车配额体系 | 我们不对外营业 |
| 插件系统（pluginapi / manifest schema / ui-bridge） | 维护成本远超收益 |
| WebSocket 传输（`openai_ws_*` 一堆 session preemption / 首输出守卫） | 我们第一版只做 HTTP SSE，见 DESIGN §4.3 |
| 多渠道矩阵（Kimi/智谱/DeepSeek/Grok/Vertex/Bedrock） | 只做 Codex 一条链 |
| 238 → 我们 ≈ 8 张表 | — |

## 4. 从它身上学到的三条"反面教材"

1. **模型别名字典会长成怪物**：它一个 `openai_model_alias.go` 就有几十个分支（`gpt-6-astra` / `gpt-5.6-sol` / `-openai-compact` ……）。
   我们的对策：别名归一表放 `constants.ts` 一个表里，只服务"审计比对"与"模型校验"，不要参与路由；路由只认上游 `/models` 返回的 slug。
2. **跨账号状态残留是最难查的 bug**：它为此专门写了 turn-state 溯源、指纹 ID 的 stage/apply 两段式、failover 时无条件覆盖 typed-nil。
   我们的对策：所有"按账号派生"的状态（session-id、thread-id、turn-state、指纹 ID）都走同一个 `perAccountDerive(accountId, seed)` 入口，禁止散落。
3. **监控别把上游打爆**：它的配额快照有 5min 正缓存 + 60s 负缓存 + singleflight。
   我们的对策：`/wham/usage` 与探活都走 singleflight + 缓存，面板"刷新"按钮也走同一入口。

## 5. 与本项目的对应关系（一句话版）

| sub2api | CodexGate |
|---|---|
| `upstream_response_model.go` | `src/audit/model-audit.ts`（§9.5.1） |
| `engine_fingerprint_signal.go` | `src/audit/engine-signal.ts`（§9.5.2，入站 + 出站共用） |
| `channel_monitor_challenge.go` | `src/audit/probe.ts`（§9.5.3） |
| `openai_codex_turn_state.go` | `src/pool/turn-state.ts`（§5.6） |
| `openai_codex_fingerprint.go` | `src/guard.ts` 的 `CODEX_FINGERPRINT_MODE`（§6.5） |
| `openai_sticky_compat.go` | `src/pool/sticky.ts`（§5.2，去掉双写，只留一层） |
| `openai_compat_prompt_cache_key.go` | `src/translate/*` 的 cache key 派生（§11） |
