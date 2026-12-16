# CodexGate 设计稿（v0.1）

决策日期 2026-12-01。对标同工作区的 `claude-gateway`（下称 ClaudeGate），把 OpenAI Codex 的
ChatGPT 订阅账号池化，对外只暴露标准 OpenAI 协议。

- 本文：设计决策、边界、模块、阶段。
- [codex-wire.md](codex-wire.md)：从 https://github.com/openai/codex 源码还原的协议事实清单
  （端点 / 头 / 体 / SSE / 错误码 / 用量接口），每条都带源码路径，作为实现依据。

---

## 1. 一句话

把 N 个 ChatGPT（Codex）OAuth 账号、或 N 个 OpenAI API Key 聚成一个号池，对外暴露
Responses API（兼容 Chat Completions 与 Anthropic Messages 两个转译口），
把指纹、归因头、出口 IP 这些风控面收干净，面板里管号池 / Key / 日志 / 额度。

## 2. 对标矩阵

| ClaudeGate 能力 | CodexGate 对应实现 | 差异与注意 |
|---|---|---|
| 号池调度：会话粘性 + 加权轮询 + 故障转移 | 同，但**粘性升级为硬绑定** | Responses 的 reasoning 密文绑定账号/组织，换号即失效，见 §5 |
| 指纹稳定化：补 Claude Code 头 | 补 Codex CLI 头：originator / UA / session-id / thread-id / x-codex-* | Codex 的头集合更多，且 UA 里嵌 OS 版本与终端类型 |
| 隐写拦截（时区/域名回传） | 归因面体检：client_metadata / turn metadata / originator 覆盖 / installation-id | 不是"隐写"，是显式上报，策略是洗而不是拦 |
| 用量与额度：`anthropic-ratelimit-*` + `/api/oauth/usage` | `x-codex-*` 响应头族 + `GET /wham/usage` | 上游直接给 5h/7d 两个窗口的已用百分比与重置时刻 |
| 出站代理 + 出口自检 | 同（http/https/socks5/socks5h，启动双查出口 IP） | chatgpt.com 挂 Cloudflare，出口必须稳定，自检默认 `block` |
| 上下文限制 | 用上游 `/models` 的 `context_window` / `effective_context_window_percent` / `auto_compact_token_limit` | 不需要自己维护 limits 表，目录自带 |
| 身份校验（归因头 / 身份行） | 客户端身份校验 + 会话一致性校验 | 校验点是 originator/UA 形状与会话头是否自相矛盾 |
| 模型发现 `/v1/models` | 同，向上游 `/models?client_version=` 拉 ModelInfo | 原生带窗口与压缩线，直接对外开放 |
| 单页面板 | 同（零依赖原生 JS，一个 `/panel/api`） | 多两页：额度窗口、粘性冲突统计 |
| OpenAI ↔ Anthropic 双向转译 | **反向**：Responses ↔ Chat Completions、Responses ↔ Anthropic Messages | 见 §11 |

**ClaudeGate 没有、但 Codex 侧必须有**的四件事：

1. **reasoning 会话绑定**（§5）——否则一换号客户端的续轮全部报错或降智。
2. **SSE 事件保真**——Responses 是事件流，`response.output_item.done` 里的 reasoning 密文
   必须逐字节下发，任何重编码都会让客户端下一轮失效。
3. **Cloudflare cookie jar**——客户端自己维护 `__cflb`/`__oailb` 路由 cookie 并按连接复用，
   网关要按账号分桶维护，否则边缘会把请求甩到不一致的机房。
4. **WebSocket 传输的显式拒绝**——新版 codex 有 responses-over-WS 传输，第一版只做 HTTP SSE，
   必须提前降级并给出可读错误（§4.3）。

## 3. 上游链路（事实，详见 codex-wire.md）

两条链，凭据类型决定走哪条：

| 凭据 | base | 推理端点 | 用量端点 |
|---|---|---|---|
| ChatGPT OAuth（订阅） | `https://chatgpt.com/backend-api/codex` | `POST {base}/responses` | `GET https://chatgpt.com/backend-api/wham/usage` |
| OpenAI API Key | `https://api.openai.com/v1` | `POST {base}/responses` | 无（只能靠响应头观察） |

常量来自源码：`CHATGPT_CODEX_BASE_URL`（model-provider-info/src/lib.rs）、
`DEFAULT_CHATGPT_BASE_URL`（model-provider/src/chatgpt_base_url.rs）、
`OPENAI_PROVIDER_ID = "openai"`、`DEFAULT_ORIGINATOR = "codex_cli_rs"`（login/src/auth/default_client.rs）。

OAuth：`https://auth.openai.com/oauth/authorize` + PKCE(S256) + `redirect_uri=http://127.0.0.1:1455/auth/callback`
（占用则退 1457），`client_id=app_EMoamEEZ73f0CkXaXp7hrann`，授权附加参数
`id_token_add_organizations=true`、`codex_cli_simplified_flow=true`、`originator=codex_cli_rs`；
换 token 走 `POST https://auth.openai.com/oauth/token`（code 交换用 form，refresh 用 **JSON** 且带
`refresh_reason`）。主动刷新时机：access_token 的 JWT `exp` 剩余 < 5 分钟，或 `last_refresh` 超过 8 天。

## 4. 对外接口

### 4.1 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/responses` | 主力。SSE 直通，逐字节透传上游事件流 |
| GET | `/v1/responses/{id}` | 不做（`store:false`，上游不存）。返回 400 并说明 |
| GET | `/v1/models` | 由上游 `/models` 快照生成，带 `context_window` 等扩展字段 |
| POST | `/v1/chat/completions` | 阶段 6，转译层 |
| POST | `/v1/messages` | 阶段 6，Anthropic 协议转译（给 Claude Code 指过来用） |
| GET | `/panel`、`/panel/api` | 面板 |
| GET | `/v1/usage` | 网关自报额度（面板同源数据） |

### 4.2 客户端接入（真 codex 客户端）

codex 的自定义 provider 会按 `base_url + /responses` 拼 URL，并把 `env_key` 指定的环境变量
作为 `Authorization: Bearer`（Provider::url_for_path / ModelProviderInfo::env_key）： 

```toml
model = "gpt-5.1-codex"
model_provider = "codexgate"

[model_providers.codexgate]
name = "CodexGate"
base_url = "http://127.0.0.1:8787/v1"
env_key = "CODEX_GATEWAY_KEY"
wire_api = "responses"
requires_openai_auth = false
```

注意 `requires_openai_auth = true` 会强制走 ChatGPT 登录流程，等于绕过网关，所以文档里要写死 `false`。

### 4.3 传输边界

- 只支持 HTTP/1.1 + SSE 与 HTTP/2（下游）。上游默认也走 h2（reqwest 默认 ALPN），可配。
- 收到 `Upgrade: websocket` 返回 `400`，body 错误码 `unsupported_transport`，
  附提示：在客户端 config 里关闭 responses websocket（字段名以抓包确认，见 §17）。
  原因：WS 传输带 `OpenAI-Beta: responses_websockets=2026-02-06` 与帧级续传状态，
  透传成本高且一旦不一致会静默降级，第一版不做。

### 4.4 鉴权与令牌

三种令牌，与 ClaudeGate 同构：

| 令牌 | 形状 | 用途 |
|---|---|---|
| 网关 Key | `sk-cgw-` + 32 base64url | 主用。面板签发，sha256 存库 |
| 自签 JWT | `gw1.` + payload + sig | 临时/脚本，带 TTL 与 Key 绑定 |
| 透传 Key | 面板勾选"透传"的 Key | 直接把客户端的 `Authorization` 透到上游（API Key 模式） |

`sk-cgw-` 前缀选它的原因：codex 客户端只要求 env_key 非空，不校验形状；而前缀让网关能在
不解析 body 的情况下完成鉴权分流。

## 5. 号池：粘性、reasoning 兼容、故障转移

### 5.1 为什么粘性必须比 ClaudeGate 更硬

Responses 的每一轮请求里，历史 `reasoning` item 带 `encrypted_content` 密文
（`include: ["reasoning.encrypted_content"]`，core/src/client.rs）。该密文与出它的
组织 / 终端用户 / 模型 / 前缀绑定，客户端自己就会在回放时剔除不匹配的项，
枚举值就是证据（codex-api/src/common.rs，`ReasoningRemovalReason`）：
`OrganizationMismatch` / `EndUserMismatch` / `ModelMismatch` / `PrefixMismatch` / `TurnBoundary`。

后果：**换号 = 这一条会话的 reasoning 全丢**。轻则质量下降（模型看不到自己的思考链），
重则上游直接 400。ClaudeGate 那种"号挂了就悄悄切"的策略在这里是有害的。

### 5.2 粘性键与绑定表

```text
粘性键（优先级）：
  1. 显式绑定：Key → 账号（面板可设，用于"这个客户端的流量固定走这个号"）
  2. 会话键：session-id + thread-id（两者都给时用 thread-id，只有 session-id 时降级）
  3. prompt_cache_key（body 字段，客户端按会话派生；缺会话头时兜底）
  4. 都没有 → 加权轮询
TTL：24h（thread 会话可以很长）；上限 8192 条 LRU
```

绑定成立后该会话**不因轮询权重迁移**；只有健康事件才会解绑，且解绑要写一条
`sticky_break` 日志（面板可见"我这个会话被换号了，原因 X"）。

### 5.3 换号的三种策略（按 Key 配置）

| 模式 | 行为 | 适用 |
|---|---|---|
| `strict`（默认） | 绑定号不可用时**拒绝**且不切号，返回 `409 session_bound_account_unavailable`，提示客户端重开 thread | 对质量敏感的场景 |
| `strip` | 换号，并把 `input` 里所有 `reasoning` 类型 item 剔除后转发，响应头标 `x-cgw-reasoning-stripped: n` | 要可用性优先 |
| `off` | 不粘性，纯轮询（等于放弃 reasoning 回放） | 压测 / 单轮请求 |

剔除逻辑注意：不能只删顶层 reasoning item，`message` item 里附属的
`internal_chat_message_metadata_passthrough.executed_tool_calls` 也可能带工具结果引用；
只删 `type: "reasoning"` 的项，工具调用/结果项保持原样（否则模型看不到自己刚才干了什么）。

### 5.4 健康判定与冷却（对齐上游错误分类）

| 上游表现 | 处理 |
|---|---|
| 401（refresh 后仍 401） | 账号 `error`，冷却 10 分钟；连续两次 → `disabled`，面板告警 |
| 403 + CF "blocked" | 冷却 30 分钟，标记 `cloudflare`，不判死（多半是出口 IP 问题） |
| 403 `invalid_workspace_selected` / `codex_workspace_access_denied` | 账号 `disabled`（工作区无权限，换号无效） |
| 429 `usage_limit_reached` | 封印到 `error.resets_at`（无则按 `limit_window_minutes`），上限 6 小时 |
| 429 其他（`rate_limit_exceeded` / TPM） | 冷却 60 秒，读 `Retry-After` |
| 429 `insufficient_quota` / `credit_balance_exhausted` / `organization_usage_limit_exceeded` | 封印（额度耗尽），到下次 `/wham/usage` 见 allowed 才复活 |
| 5xx / 503 `server_is_overloaded` `policy_capacity_unavailable` | 冷却 30 秒，重试其他号 |
| 400 `context_length_exceeded` | 不牵连账号，原样回给客户端（客户端会自己压缩重试） |
| 400/403 `cyber_policy` `bio_policy` `misalignment_policy_violation` | 不换号、不冷却，原样回（内容策略，换号只会放大风控） |
| 200 但流内 `response.failed` | 按 error.code 归入上表；已出字的不重试 |

冷却/封印对**会话绑定**的影响：进入封印的账号，其绑定的会话在下一次请求时按 §5.3 处理。

### 5.5 加权轮询

与 ClaudeGate 一致：按 `weight` 展开槽位；新账号默认 weight=1；面板可调。
API Key 账号与 OAuth 账号混池时，Key 账号不参与"额度封印"（没有用量接口），只按响应头。

### 5.6 turn-state 溯源：代理独有的矛盾信号

`x-codex-turn-state` 是上游在**响应头**里铸造的不透明 blob，客户端在同一回合的后续请求中原样回带
（codex 侧从 `/responses` SSE、`/responses/compact` JSON、WS 握手三处捕获）。
它由上游按"出站身份"铸造，**同账号回放自洽，跨账号回放是真 Codex 永远不会产生的矛盾**。

真机客户端不会自己发现这件事，所以网关必须自己防：

| 时刻 | 动作 |
|---|---|
| 响应提交前 | 记下"本下游会话（Key + 客户端 session 标识）的 turn-state 由哪个账号铸造"，TTL 跟粘性一致 |
| 出站前 | 客户端回带的 turn-state 若不是当前账号铸造的 → **剥离该头**（只剥离、不注入） |
| 首输出守卫 | 暂存的头在 failover 时整体丢弃，只有真正写回客户端时才落溯源表（否则被丢弃的 attempt 会污染表，导致后续误剥离） |

这条与 §5.3 的 `strip` 模式互补：reasoning 剔除解决"模型看不懂自己的思考链"，
turn-state 剥离解决"上游看到不可能的跨账号回放"。两者都不改变对外语义，客户端无感。

## 6. 指纹守卫（三层）

### 6.1 身份层（看客户端像不像 Codex）

要求（`GUARD_MODE=strict` 时默认校验）：

| 头 | 合法形状 | 备注 |
|---|---|---|
| `user-agent` | `^codex_cli_rs/\d+\.\d+\.\d+ \(` | 源码里 UA 由 originator + 版本 + OS + 终端 UA 拼成 |
| `originator` | 默认 `codex_cli_rs`，允许 `codex_vscode` / `codex-tui` / `Codex *` | `is_first_party_originator` |

不合规 → `400 invalid_client_identity`，错误体里列出缺项（与 ClaudeGate 同风格，便于自查）。
第三方客户端（SDK、curl）走 Key 上的 `use_codex_fingerprint=false`：不校验，但**强制注入**。

### 6.2 协议层（把请求补成真客户端的样子）

`injectCanonicalHeaders` 的对应物：

| 头 | 注入值 |
|---|---|
| `originator` | `FINGERPRINT_ORIGINATOR`（默认 `codex_cli_rs`） |
| `user-agent` | `FINGERPRINT_UA`（默认按 `codex_cli_rs/<ver> (<OS> <ver>; <arch>) <term>` 模板生成，OS 段可用 `VERSION_LOCK` 固定） |
| `session-id` | 由 Key 种子派生（SM3/SHA256 取 16 字节 → hex），同一 Key 跨请求稳定 |
| `thread-id` | 客户端没给就从 `prompt_cache_key` 派生；再没有就用 session-id 派生 |
| `x-client-request-id` | 必须等于 `thread-id`（源码里就是这么写的） |
| `x-codex-exclude` | `tools,usage.attribution`（客户端给了就保留） |
| `Accept` | `text/event-stream` |

**union 模式**：老版本 codex 用 `session_id` / `conversation_id`，新版本用 `session-id` / `thread-id`。
默认 `HEADER_MODE=union`：客户端给了哪套就保留哪套，缺的那套也补上同名派生值，
两套值保持一致（同一会话）。这样无论上游按哪套做限流/缓存，都不会看到"半套头"。

### 6.3 传输层（TLS / HTTP2 指纹）

codex 用 reqwest + rustls（Windows 分支显式走 rustls provider），ALPN h2。
网关侧对齐项：

| 维度 | 做法 |
|---|---|
| TLS 版本 | 1.2–1.3，默认只开 1.3 的 AEAD 套件 |
| 套件表 | `TLS_CIPHERS=rustls` 预设：`TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256`（1.2 段：`ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256`），比 Node 默认少 30+ 个老套件 |
| ALPN | `h2,http/1.1` |
| 头顺序 | 用 `rawHeaders` 重建（ClaudeGate 已有先例），不排序、不改大小写 |
| HTTP/2 SETTINGS | `UPSTREAM_HTTP2_SETTINGS` 可覆盖；默认对齐 reqwest/hyper 默认值（initial window 2MB、max concurrent streams 200、enable push 0） |

JA3 只能近似，不能伪造：Node 的 ClientHello 扩展顺序、GREASE、key_share 组成与 rustls 不同。
文档里要像 ClaudeGate 那样写清"边界"：套件表 + 版本 + ALPN + 头顺序是能控的部分，
handshake 指纹只是同族相似。真正的兜底是**出口 IP 稳定 + 行为像真客户端**。

### 6.4 Cloudflare 与出站

- 每账号一个 cookie jar，只存 `__cflb` / `__oailb`（路由与负载均衡提示），
  **绝不**跨账号共享（源码里共享 store 明确禁止存账号态 cookie：chatgpt_cloudflare_cookies.rs）。
- `CF_COOKIE_MODE=per_account|shared|off`，默认 per_account。
- 出口自检：启动时带/不带代理各查一次出口 IP，相同即判代理未生效，`IP_CHECK=block` 拒绝启动
  （沿用 ClaudeGate 的判定法）。
- 403 + `Cloudflare` 时错误文案要抄上游的语义："可能来自受限地区"，面板里给出该账号的出口 IP 与时间。

### 6.5 指纹收敛：一个号被多人用时，上游会数设备数

多人共享同一个 OAuth 账号时，每个用户的 codex 客户端都会带自己的
`x-codex-installation-id` / `session-id` / `thread-id`，上游据此统计"一台机器上长出了多少个
设备与会话"。收敛模式把这些标识改写成账号级恒定值（seed 由账号派生，落库可复现）：

| 模式 | 改写范围 | 上游看到的形状 |
|---|---|---|
| `off`（默认） | 不收敛，原样透传 | 真实分布，等于把风控面直接暴露给上游 |
| `device` | installation_id | 1 设备 + N 会话 |
| `session` | + session_id（thread_id 由客户端原始 session 确定性派生） | 1 设备 + 1 会话 + N 线程（最像正常用户开 subagent） |
| `full` | 全部 | 1 设备 + 1 会话 + 1 线程 |

实现要点：请求体里的 `client_metadata` 与出站头必须用**同一份**派生 ID（否则 body 与 header 自相矛盾，
比不收敛更可疑）；failover 换号时必须整体重算并覆盖，绝不能残留上一个账号的 ID。

## 7. 归因面体检（对应 ClaudeGate 的隐写拦截）

Codex 回传的身份信息是**显式**的，不是隐写。体检对象：

| 项 | 位置 | 处理 |
|---|---|---|
| `client_metadata` | 请求体字段 | 白名单键保留，其余 strip；`LOG` 模式只记键名不记值 |
| `x-codex-turn-metadata` | 头（base64/JSON） | 同上 |
| `x-codex-installation-id` | 头 | 有值就透传（真客户端有），缺失不补 |
| `originator` 覆盖 | 头 | 非一方 originator 一律改成规范值 |
| `x-codex-beta-features` / `x-codex-routing-hint` / `x-codex-window-id` | 头 | 透传，属于功能协商，不是身份 |
| `session-id` / `thread-id` | 头 | 透传（粘性需要），但禁止与账号绑定表冲突 |

`TELEMETRY_INSPECT=block|strip|log|off`，默认 `strip`。
与 ClaudeGate 的差别：这里**没有**"检测到就整单拒绝"的默认——Codex 的归因字段是协议的一部分，
拦了会破坏功能；真正的风险在出口与账号行为，不在字段本身。

## 8. 用量与额度

### 8.1 上游能力

- `GET /wham/usage`（ChatGPT 链路）：`plan_type`、`rate_limit.primary_window{used_percent, limit_window_seconds, reset_after_seconds, reset_at}`、
  `secondary_window` 同构、`credits{has_credits, unlimited, balance}`、`additional_rate_limits[]`、
  `spend_control`、`rate_limit_reset_credits`。
- 响应头族（每次推理响应都带，订阅链路）：
  `x-codex-primary-used-percent` / `x-codex-primary-window-minutes` / `x-codex-primary-reset-at`
  与 `x-codex-secondary-*`；`x-codex-credits-has-credits|unlimited|balance`；
  `x-codex-rate-limit-reached-type`；`x-codex-promo-message`；`x-codex-active-limit`。
- 429 的 body 里有 `error.type=usage_limit_reached` + `plan_type` + `resets_at` + `limit_window_minutes`。

### 8.2 记账

六维 token（比 Claude 的四维多两个）：

| 字段 | 来源 |
|---|---|
| input_tokens | `usage.input_tokens` |
| cached_input_tokens | `usage.input_tokens_details.cached_tokens` |
| cache_write_input_tokens | `usage.input_tokens_details.cache_write_tokens` |
| output_tokens | `usage.output_tokens` |
| reasoning_tokens | `usage.output_tokens_details.reasoning_tokens` |
| total_tokens | `usage.total_tokens` |

流式必须在**每个事件**里同步抄进记账对象（ClaudeGate 踩过的 close 早于赋值的竞态，这里同样存在）。

### 8.3 额度判定与封印

- `usage` 快照每分钟刷新一个号（可配 `USAGE_POLL_SEC`，默认 900s；面板"刷新额度"手动）。
- 封印条件：`allowed=false` 且 `used_percent>=100`，或 429 usage_limit_reached，或 credits 归零且非 unlimited。
- 复活：到 `reset_at` 或 reset_credits 消费后由调度器按需复活（不做时间节流）。
- 面板展示：主窗口（5h）环 + 次窗口（7d）环 + credits + plan_type + 最近一次探测时间与原文
  （原文挂 title，对不上数先看原文，这条经验照抄 ClaudeGate）。

## 9. 存储（SQLite / node:sqlite，WAL）

| 表 | 内容 |
|---|---|
| `accounts` | 凭据（access/refresh/id_token 密文、account_id、plan_type）、状态、冷却、封印、usage 快照、限流观测、cookie jar 版本 |
| `api_keys` | Key（sha256 + 前缀）、指纹策略、粘性模式、白名单、配额开关、透传标记 |
| `api_key_usage` | 按 Key 按天：请求数 + 六维 token |
| `request_logs` | 每请求：来源 IP、协议、model、account、session_id、thread_id、status、耗时、token、`outcome`、拦截原因、`reasoning_stripped` |
| `runtime_logs` | 进程事件 |
| `settings` | 面板可改项 |
| `sticky_bindings` | 会话键 → 账号，TTL，命中次数，断开原因（ClaudeGate 放内存，这里落库以便重启不炸会话） |

迁移方式同 ClaudeGate：`CREATE TABLE IF NOT EXISTS` + `PRAGMA table_info` 补列。

## 9.5 上游模型实锤（防掺水）

中转站最常见的手法是"降级服务"：请求写 `gpt-5.1-codex-max`，上游实际用便宜模型回包，
或者干脆把请求丢给另一个更便宜的号池。判断"上游真正是谁、真的用了哪个模型"，
只能靠**响应自报 + 引擎指纹 + 主动探活**三条证据链，单靠一条都会误判。

### 9.5.1 证据一：响应自报模型（最便宜，每次都做）

Responses 的每个事件里都带 `response.model`（`response.completed` 是终态），
chat 是 `model`，Gemini 是 `modelVersion`，Anthropic 是 `message.model`。做法：

```text
逐帧（SSE）或整包（非流式）抽 model 字段
  · 终态事件（response.completed / .done / .failed / .incomplete / .cancelled）优先
  · 否则取第一条声明；后续声明与不同时标 conflict
  · 只有在需要时才做 JSON 校验，避免每帧全量解析（delta 帧大多不带 model）
落库：upstream_response_model（响应自报）、upstream_model（映射后实发）、sent_model
判定：mismatch = sent_model != response_model（大小写不敏感）
```

关键在于**比较对象是"实发模型"而不是"客户端请求的模型"**：网关可能因为模型映射、
别名归一或调度改写把 `gpt-5.1-codex` 发成 `gpt-5.1-codex-max`，那不是掺水。
三级口径：

| 口径 | 含义 | 处置 |
|---|---|---|
| 完全一致 | 正常 | 无 |
| **变体等价**（去掉 `-latest`、`-YYYY-MM-DD`、`-YYYYMMDD` 后相等，或别名归一后相等） | 上游用同族别名回包，正常 | 记 `variant`，面板黄标，不告警 |
| 不同族 | 疑似掺水 | 记 `mismatch`，面板橙标 + 可配置告警 |

注意"只审计不拦"这个取舍：观察逻辑不进入转发路径，出现 mismatch 也照常把上游的响应给客户端
（否则用户拿到的是一个和上游不一致的响应，问题反而变成网关的）。要拦的话必须走
`MODEL_AUDIT_MODE=block` 显式开启，并明确返回 `model_mismatch` 错误码。

### 9.5.2 证据二：引擎指纹（判断"这真的是 OpenAI 的 Codex 后端吗"）

真 Codex 后端的响应会带 `x-codex-*` 家族头（`window-id`、`turn-state`、限流族等）。
被二次转售的通道往往只有裸 OpenAI 兼容头，或者干脆是自己造的。
所以做成**可配置信号表**（AND 组合 / 行内 OR 变体）：

| 信号类型 | 例子 |
|---|---|
| `header_exact` | `session-id` / `session_id` |
| `header_prefix` | `x-codex-`（默认必选） |
| `body_path` | `client_metadata.x-codex-window-id` |

同一套信号表两头用：**入站**判"客户端是不是真 codex"（对标 §6.1 的身份层），
**出站**判"上游是不是真 Codex 引擎"。默认只勾 `header_prefix: x-codex-`，
其余预置不勾，由使用者在面板按实测结果开。

### 9.5.3 证据三：主动探活（花最少的钱证明模型真的在工作）

对号池里的每个号（或每个可疑通道）定时发一次**确定性算术题**，用 few-shot 固定模板压低随机性，
`max_tokens` 给 50 就够，然后从响应里抽整数与期望值比对：

```text
prompt: "Calculate and respond with ONLY the number, nothing else.
         Q: 3 + 5 = ?  A: 8
         Q: 12 - 7 = ? A: 5
         Q: <随机 a> <+|-> <随机 b> = ?  A:"
判定：响应里出现期望整数 → 通过；否则 failed（模型被掉包成小模型/被中间层伪造时最先露馅）
附加：单次耗时 ≥ 6s 记 degraded；HEAD 打 endpoint origin 探连通性
成本：每题 ~30 token，比拉一次真实对话便宜两个数量级
```

探活只证明"这个号当下能用、用的是个会算数的模型"，**不能**证明它就是 `gpt-5.1-codex-max`——
模型身份仍以 §9.5.1 的自报为准，所以两者都要有，不要互相替代。

### 9.5.4 数据模型与呈现

| 字段 | 表 | 说明 |
|---|---|---|
| `sent_model` | request_logs | 实际发给上游的模型名（映射后） |
| `response_model` | request_logs | 响应自报的模型名 |
| `model_audit` | request_logs | `match` / `variant` / `mismatch` / `unknown` |
| `engine_fingerprint_ok` | request_logs | 本次响应是否命中引擎信号 |
| `model_audit_daily` | 聚合 | 按账号 × 模型 × 天统计 mismatch 率，面板出曲线 |

面板呈现：模型单元格显示 `请求模型 ↳ 实发模型 ↳ 响应自报模型`，
mismatch 用橙色徽章、variant 用琥珀色；点开是本次的 request_id、账号、出口 IP、引擎信号命中明细。
告警：某账号 24h 内 mismatch 率 > `MODEL_AUDIT_ALERT_PCT`（默认 20%）且样本 ≥ 20 时，
面板红条 + `runtime_logs` 告警，不自动禁用（避免误伤别名回包）。

## 10. 上下文与模型目录

上游 `GET {base}/models?client_version=<ver>` 返回 `{ models: ModelInfo[] }`，字段含
`slug / display_name / context_window / max_context_window / auto_compact_token_limit /
effective_context_window_percent / supported_reasoning_levels / default_reasoning_level /
support_verbosity / visibility / supported_in_api / priority / use_responses_lite`。

- 内存快照 + 磁盘兜底 + ETag 条件请求（上游支持 `ETag`），TTL 6h。
- `/v1/models` 输出：原生字段 + 网关扩展 `{ context_window, effective_input_tokens, gateway: { account_hint } }`。
- `CONTEXT_GUARD`：输入 token 的超前拦截。估算口径对齐 codex 的 `estimate_item_token_count`
  （文本按 UTF-8 字节 / 4；图片不数 base64：普通图 ≈1,844 tokens，`detail:"original"` 按 32px patch 计、
  上限 10,000；reasoning/compaction 密文按 codex 公式折算）。预算 = `min(可用窗口,
  max(context_window × (1 − CONTEXT_HEADROOM), 自动压缩阈值))`——不得抢在 codex 自己自动压缩
  （默认 90% 窗口）之前拦截，否则 codex 收到 400 会把线程标成"上下文已满"并钉死。超限返回
  `400 context_length_exceeded`（**必须用上游同一 error.code**；上游真超限也是这个码）。
  详见 [context-guard.md](context-guard.md)。
- Fast 模式：Codex 的 Fast 不是模型，是目录 `service_tiers` 里的档位（id `priority`、name `Fast`）；选中后请求体带
  `service_tier:"priority"`（config 的 `"fast"` 归一到它，默认档不发）。网关透传并记 `service_tier`；
  `/v1/chat/completions` 把 fast/priority 映射成 priority、flex 直通。另提供 `<模型>-fast` 虚拟模型 ID：
  `/v1/models` 两种形状都列，请求换回真实模型并强制 priority（Key 白名单允许基础模型即可用别名；
  日志 model=别名、sentModel=基础模型）。详见 [fast-mode.md](fast-mode.md)。
- `MODEL_DISABLED` + 面板勾选取并集，隐藏 = 不在 `/v1/models` 且推理端点拒收 `model_not_found`。

## 11. 转译层

只做 OpenAI 家族（Codex 是 OpenAI 家的，不引入 Anthropic 协议）：

| 入口 | 映射 | 主要坑 |
|---|---|---|
| `/v1/chat/completions` | messages ↔ input[]；`tool_calls` ↔ `function_call`/`function_call_output`；`max_tokens` ↔ `max_output_tokens`；`reasoning_effort` 直传；流式把 Responses 事件合成 `chat.completion.chunk` | `store:false` 下多轮要靠客户端回传完整历史；reasoning 密文在 chat 协议里无法表达 → 该入口不保证思考链回放 |
| `/v1/images/generations`、`/v1/images/edits` | 直通 Codex 的 `{base}/images/*`（JSON 体，`images:[{image_url|file_id}]`） | OpenAI 标准客户端发的是 multipart → 网关转成 JSON；生图是同步长任务，不能提前吐字节，否则上游真实错误会变成"图片不完整" |

chat 入口会派生确定性 `prompt_cache_key`（model + effort + tools + system + 首条 user），
保证跨请求的缓存命中不因协议转译而丢失。

## 12. 面板

同 ClaudeGate 的零依赖单页（token 设计 + 组件 + 视图 + 外壳），一个 `/panel/api`，`action` 查询参数，
`X-Admin-Token` 鉴权，首次启动派发登录密钥并在日志打印一次。

页面：

1. 概览：号池健康、今日请求/六维 token、错误分布（401/403/429/5xx/策略拦截）
2. 号池：账号列表（邮箱/plan_type/状态/权重/两个窗口环/credits/最近探测）、OAuth 登录、批量粘贴 refresh_token、导入 API Key
3. Key：签发、指纹策略、粘性模式、模型白名单、用量
4. 请求日志：按 session/thread 过滤，标记"该会话被换号"
5. 运行日志
6. 设置：guard/telemetry/context/model/usage 轮询/出口与代理

## 13. 配置项（env，面板可热改的标 §）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` / `HOST` | 8787 / 0.0.0.0 | |
| `PUBLIC_URL` | 空 | 首页展示的接入地址 |
| `DATA_DIR` | `./data` | SQLite 与 `admin.json` |
| `UPSTREAM_BASE` | 按凭据类型 | ChatGPT 链路默认 `https://chatgpt.com/backend-api/codex` |
| `UPSTREAM_PROXY` | 空 | 支持 `http/https/socks5/socks5h`；也认标准 `HTTPS_PROXY` |
| `IP_CHECK` | `block` | `off/warn/block` |
| `GUARD_MODE` § | `strict` | `strict/lenient/off` |
| `GUARD_REQUIRE` § | `user-agent,originator` | |
| `INJECT_MISSING` § | `false` | 缺身份头时补而不是拒 |
| `HEADER_MODE` § | `union` | `canonical/union/off` |
| `FINGERPRINT_ORIGINATOR` | `codex_cli_rs` | |
| `FINGERPRINT_UA` | 模板生成 | `{originator}/{ver} ({os} {osver}; {arch}) {term}` |
| `FINGERPRINT_TERM` | `vscode/1.104.0` | UA 尾段，按抓包校准 |
| `SESSION_STICKY_TTL_SEC` § | 86400 | |
| `REASONING_CONFLICT` § | `strict` | `strict/strip/off`，见 §5.3 |
| `TELEMETRY_INSPECT` § | `strip` | `block/strip/log/off` |
| `MODEL_VALIDATION` § | `strict` | |
| `MODEL_DISABLED` § | 空 | 逗号/空格分隔 |
| `MODEL_AUDIT_MODE` § | `log` | `log/block/off`，见 §9.5.1 |
| `MODEL_AUDIT_ALERT_PCT` § | 20 | 24h mismatch 率告警阈值（%） |
| `ENGINE_FINGERPRINT_SIGNALS` § | `[{"type":"header_prefix","match":["x-codex-"],"required":true}]` | 引擎信号表，入站/出站共用 |
| `PROBE_ENABLED` § | `true` | 主动探活开关，见 §9.5.3 |
| `PROBE_INTERVAL_SEC` § | 300 | 探活周期 |
| `CODEX_FINGERPRINT_MODE` § | `off` | `off/device/session/full`，见 §6.5 |
| `CONTEXT_GUARD` § | `block` | `block/log/off` |
| `CONTEXT_HEADROOM` | 0.1 | 额外余量（预算不低于自动压缩阈值，不高于可用窗口） |
| `TOKEN_AUTO_REFRESH` | `on` | 令牌巡检 |
| `TOKEN_REFRESH_LEAD_SEC` | 300 | 对齐上游 5 分钟窗口 |
| `USAGE_POLL_SEC` § | 900 | |
| `TLS_MIN` / `TLS_MAX` / `TLS_CIPHERS` / `UPSTREAM_ALPN` | 见 §6.3 | |
| `CF_COOKIE_MODE` | `per_account` | `per_account/shared/off` |
| `MAX_BODY_BYTES` | 32MB | Responses 的 input 会很大 |
| `SSE_IDLE_TIMEOUT_MS` | 300000 | 对齐上游 `stream_idle_timeout` 默认 |
| `ADMIN_TOKEN` | 空 | 逃生口 |

## 14. 模块地图

```text
src/
  index.ts              监听、启动日志、优雅退出
  server.ts             路由装配、每请求上下文、记账、收尾落库
  config.ts             环境变量解析 + 面板热应用
  constants.ts          上游常量（base/端点/头名/错误码/UA 模板）
  ids.ts                请求 ID（req_ 前缀沿用 ClaudeGate 约定）
  guard.ts              身份层守卫 + 协议层注入
  proxy.ts              上游调用：挑号 + 注入凭据 + 粘性解绑
  upstream.ts           Agent/代理、SSE 转发、用量嗅探、响应头透传
  oauth.ts              PKCE 登录、token 刷新（JSON 体 + refresh_reason）
  tokens.ts             自签网关令牌
  models.ts             模型目录快照

  upstream/  headers.ts request.ts stream.ts sse.ts
  pool/      scheduler.ts credentials.ts usage.ts exhaustion.ts observe.ts sticky.ts turn-state.ts
  security/  telemetry.ts identity.ts inspect.ts
  audit/     model-audit.ts engine-signal.ts probe.ts
  routes/    responses.ts models.ts chat.ts anthropic.ts panel.ts admin.ts
  translate/ chat-to-responses.ts responses-to-chat.ts anthropic-to-responses.ts responses-to-anthropic.ts
  store/     db.ts accounts.ts apikeys.ts logs.ts settings.ts sticky.ts
  panel/     api.ts shell.ts tokens.ts views.ts components.ts client/
  net/       proxy.ts request.ts ipcheck.ts
  http/      body.ts respond.ts context.ts pages.ts
  middleware/ auth.ts quota.ts
```

## 15. 交付状态（v0.3：插件化 Fastify + rustls 指纹对齐）

整体迁移到 `app/`：后端 `app/server`（Fastify 5，唯一运行时依赖），前端 `app/web`（Vue 3 + Vite + naive-ui），
测试 `app/test`（106 项断言全绿）。相比 v0.1 新增：请求规范化（头白名单 + 体归一）、
Cloudflare `/cdn-cgi/trace` 出口自检、TLS 指纹旋钮（ECDH 曲线/sigalgs/无重协商）、降智三列。

## 15.0 原 v0.1 交付状态

六个阶段一次做完，`node test/run-all.ts` 77 项断言全绿。

| 阶段 | 内容 | 状态 |
|---|---|---|
| 1 | 骨架 + `sk-cgw-` 鉴权 + `/v1/responses` 透传 + SSE + `/v1/models` | 完成 |
| 2 | 号池 + 粘性绑定 + reasoning 三模式 + 冷却/封印 + 故障转移 | 完成 |
| 3 | 指纹三层 + 归因体检 + 代理与出口自检 + turn-state 溯源 | 完成 |
| 4 | 用量抓取 + 六维记账 + 额度封印与复活 | 完成 |
| 4.5 | 模型实锤三件套（响应自报 / 引擎信号 / 主动探活） | 完成 |
| 5 | 面板（号池/Key/日志/会话/运行日志/设置） | 完成 |
| 6 | chat 转译 + 生图 + 文档 + Docker/CI | 完成 |

实现细节与模块地图见 [implementation.md](implementation.md)。

## 15.1 原分阶段计划（存档）

| 阶段 | 内容 | 验收 |
|---|---|---|
| 1 | 骨架 + `sk-cgw-` 鉴权 + `/v1/responses` 单账号透传 + SSE 逐字节转发 + `/v1/models` | 真 codex 客户端能跑通一轮含工具调用的会话 |
| 2 | 号池 + 粘性绑定 + `REASONING_CONFLICT` 三模式 + 冷却/封印 + 故障转移 | 拔掉绑定号后：`strict` 返回 409、`strip` 能继续跑且日志标剔除数 |
| 3 | 指纹守卫三层 + 归因体检 + 代理与出口自检 + CF cookie jar | 关闭守卫的系统 curl 请求被拒并列出缺项；第三方 SDK 被补成规范头 |
| 4 | 用量抓取 / 六维记账 / 额度封印与复活 / 面板"额度"页 | 429 usage_limit_reached 后账号进入 exhausted，到点自动复活 |
| 4.5 | 模型实锤三件套（响应自报 / 引擎信号 / 主动探活）+ 面板审计视图 | 造一个"降级回包"的假上游，mismatch 能被标出来且不误伤别名 |
| 5 | 面板全量（号池/Key/日志/设置） | 面板能登录、能查每请求、能重置登录密钥 |
| 6 | 转译层（chat / anthropic）+ 文档 + Docker/GHCR + CI | Claude Code 指到 `/v1/messages` 能跑通；CI 绿 |

## 16. 风险

1. **条款**：OpenAI 使用条款与 ChatGPT 订阅服务默认不允许把订阅凭据当 API 转售/代路由，
   与 Anthropic 2026-02 那波收紧同类。默认路径建议引导用户用 API Key 模式；
   OAuth 号池作为自用/小圈子选项，风险由使用者承担。README 与面板都要有一句。
2. **Cloudflare**：chatgpt.com 的 CF 会对陌生 IP / 异常头直接 403，号池的出口 IP 必须稳定，
   且不要在同一 IP 上高并发切号。
3. **封号**：多账号同 IP、同 UA 高并发是最明显的特征；`weight` 与并发上限要克制（默认
   `ACCOUNT_MAX_INFLIGHT=2`）。
4. **上游契约漂移**：Codex 迭代很快（本次分析对应 2026-12-01 main），头名与错误码会变。
   所有上游常量集中在 `constants.ts`，并保留 `capture-probe` 抓包脚本做回归。
5. **SSE 保真**：任何"顺手改一下事件"的优化都会让 reasoning 回放失效；转发层禁止 JSON 重编码。

## 17. 待抓包确认（实现前先跑一遍）

1. 真机版 codex 的完整请求头集合与顺序（对齐 `capture-probe` 的做法：本地 mock 上游 + 真客户端）。
2. `originator` 是否白名单校验（非一方 originator 会不会被降级）。
3. `session-id`/`thread-id` 与 body `prompt_cache_key` 是否必须一致。
4. 上游是否 h2-only（决定 `UPSTREAM_ALPN` 默认值）。
5. 429 的 `x-codex-primary-reset-at` 是 unix 秒还是 ISO（源码按 `i64` 解析，应为秒）。
6. WS 传输开关的配置字段名与默认值（决定 §4.3 的错误文案）。
7. `/wham/usage` 对 API Key 账号是否可用（预期 404/403，用于面板显示"查询失败"原因）。
8. `x-codex-exclude` 的取值是否影响下游客户端解析（`usage.attribution` 被排除时客户端是否仍能取 token）。
