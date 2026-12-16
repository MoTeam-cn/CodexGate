# codex 上游契约事实清单

来源：`openai/codex` @ main（2026-12-01 抓取，11750 个文件 / 6218 个 .rs）。
每条都标了源码路径；标【推断】的是从代码结构推出、未抓包验证的结论。

## 1. 端点与 base

```rust
// codex-rs/model-provider-info/src/lib.rs
pub const OPENAI_PROVIDER_ID: &str = "openai";
pub const CHATGPT_CODEX_BASE_URL: &str = "https://chatgpt.com/backend-api/codex";

// codex-rs/model-provider/src/chatgpt_base_url.rs
pub const DEFAULT_CHATGPT_BASE_URL: &str = "https://chatgpt.com/backend-api/";
const FEDRAMP_CHATGPT_BASE_URL: &str = "https://gov.chatgpt.com/backend-api/";
```

| 用途 | 方法 | URL | 源码 |
|---|---|---|---|
| 推理 | POST | `{base}/responses` | codex-api/src/endpoint/responses.rs（该路径是源码里写死的字面量 `"/responses"`） |
| 模型目录 | GET | `{base}/models?client_version=<ver>` | codex-api/src/endpoint/models.rs |
| 用量 | GET | `https://chatgpt.com/backend-api/wham/usage` | backend-client/src/client/rate_limit_resets.rs（`rate_limit_status_url`） |
| 用量（另一套路径风格） | GET | `{base}/api/codex/usage` | 同上，`PathStyle::CodexApi` |
| 重置额度券 | GET | `/wham/rate-limit-reset-credits` | 同上 |
| 用户设置 | GET | `/wham/settings/user` | backend-client/src/client.rs |
| OAuth 授权 | GET | `https://auth.openai.com/oauth/authorize` | login/src/server.rs（`DEFAULT_ISSUER`） |
| OAuth 换 token | POST | `https://auth.openai.com/oauth/token` | login/src/auth/manager.rs（`REFRESH_TOKEN_URL`） |
| OAuth 撤销 | POST | `https://auth.openai.com/oauth/revoke` | 同上（`REVOKE_TOKEN_URL`） |
| Realtime 呼叫 | POST | `/realtime/calls` | core/src/client.rs |
| 记忆摘要 | POST | `/memories/trace_summarize` | 同上 |

`Provider::url_for_path` 的行为：base 去尾 `/`，path 去头 `/`，中间补一个 `/`，再拼 query params
（codex-client/src/provider.rs）。所以 `base_url = http://127.0.0.1:8787/v1` → `/v1/responses`。

## 2. 凭据与 auth.json

```rust
// codex-rs/login/src/auth/storage.rs
pub struct AuthDotJson {
    auth_mode: Option<AuthMode>,
    #[serde(rename = "OPENAI_API_KEY")] openai_api_key: Option<String>,
    tokens: Option<TokenData>,
    last_refresh: Option<DateTime<Utc>>,
    agent_identity / personal_access_token / bedrock_api_key / bedrock_access_keys ...
}

// codex-rs/login/src/token_data.rs
pub struct TokenData {
    id_token: IdTokenInfo,   // 序列化时写回原始 JWT 字符串
    access_token: String,
    refresh_token: String,
    oauth_provenance: Option<{issuer, client_id}>,
    login_owner_id: Option<String>,
    account_id: Option<String>,
}
```

id_token 里用到的 claim（`parse_chatgpt_jwt_claims`）：

| claim 路径 | 字段 |
|---|---|
| `https://api.openai.com/auth` | `chatgpt_plan_type`、`chatgpt_user_id`（或 `user_id`）、`chatgpt_account_id`、`chatgpt_account_is_fedramp` |
| `https://api.openai.com/profile` / 顶层 `email` | 邮箱 |

令牌前缀：`at-` 表示 personal access token（login/src/auth/access_token.rs）。

## 3. OAuth 流程

```text
authorize: {issuer}/oauth/authorize
  response_type=code
  client_id=app_EMoamEEZ73f0CkXaXp7hrann
  redirect_uri=http://127.0.0.1:1455/auth/callback     (端口占用退 1457)
  code_challenge=<S256>  code_challenge_method=S256
  state=<32B base64url>
  id_token_add_organizations=true
  codex_cli_simplified_flow=true
  originator=codex_cli_rs
  [可选] allowed_workspace_id / current_workspace_id / login_hint / connection
exchange: POST {issuer}/oauth/token  (Content-Type: application/x-www-form-urlencoded)
  grant_type=authorization_code, client_id, code, redirect_uri, code_verifier
refresh : POST https://auth.openai.com/oauth/token  (Content-Type: application/json)
  {grant_type: "refresh_token", client_id, refresh_token, refresh_reason?}
  refresh_reason ∈ proactive_expiry | scheduled | unauthorized_recovery | forced
```

- 代码交换用 form，刷新用 **JSON**（login/src/oauth/client.rs 的 `TokenEncoding` 注释与调用点）。
- 主动刷新：access_token 的 JWT `exp` 剩余 ≤ 5 分钟（`CHATGPT_ACCESS_TOKEN_REFRESH_WINDOW_MINUTES=5`），
  或 `last_refresh` 超过 8 天（`TOKEN_REFRESH_INTERVAL=8`）。
- 刷新失败文案已分类：expired / reused / invalidated / unknown / account_mismatch（login/src/auth/manager.rs）。
  网关要按这几类决定"禁用账号"还是"重登录"。
- 撤销接口存在（`POST /oauth/revoke`），面板"删除账号"可以顺带撤销。

## 4. 请求头（推理请求）

基线来自两处：默认客户端头（login/src/auth/default_client.rs 的 `default_headers`）+ 每次请求的认证与
会话头（model-provider/src/bearer_auth_provider.rs、codex-api/src/requests/headers.rs、codex-api/src/endpoint/responses.rs）。

| 头 | 值 | 来源 |
|---|---|---|
| `authorization` | `Bearer <access_token>`（API Key 模式为 `Bearer sk-...`） | bearer_auth_provider.rs |
| `chatgpt-account-id` | `account_id`（有则加，空则不加） | bearer_auth_provider.rs / openai_headers.rs |
| `X-OpenAI-Fedramp` | `true`（FedRAMP API Key） | bearer_auth_provider.rs |
| `originator` | `codex_cli_rs`（可被 `CODEX_INTERNAL_ORIGINATOR_OVERRIDE` 覆盖；**等于默认值时不再单独加线程级 originator**） | default_client.rs `add_originator_header` |
| `user-agent` | `{originator}/{CARGO_PKG_VERSION} ({os_type} {os_version}; {arch}) {terminal_ua}`，可选再接 ` (suffix)` | default_client.rs `get_codex_user_agent` |
| `accept` | `text/event-stream` | endpoint/responses.rs |
| `x-client-request-id` | = thread_id | endpoint/responses.rs |
| `session-id` | 会话 ID | requests/headers.rs `build_session_headers` |
| `thread-id` | 线程 ID | 同上 |
| `x-codex-exclude` | `tools,usage.attribution`（Retain 策略时只 `tools`） | core/src/client.rs `build_responses_headers` |
| `x-codex-beta-features` | 会话级 beta 键，逗号分隔 | 同上 |
| `x-codex-turn-state` | 粘性路由令牌（流里回传） | 同上 |
| `x-codex-routing-hint` | 路由提示 | core/src/client.rs |
| `x-codex-window-id` / `x-codex-parent-thread-id` | 窗口与父线程（subagent 场景） | core/src/client.rs |
| `x-codex-installation-id` | 安装 ID | core/src/client.rs |
| `x-openai-subagent` | `review` / `compact` / `memory_consolidation` / `collab_spawn` / 自定义 | requests/headers.rs `subagent_header` |
| `x-openai-memgen-request` | `true`（记忆合并请求） | core/src/client.rs |
| `x-openai-internal-codex-residency` | `us`（托管策略要求时） | default_client.rs + model-provider-info `RESIDENCY_HEADER_NAME` |
| `OpenAI-Beta` | `responses_websockets=2026-02-06`（**仅 WebSocket 传输**） | core/src/client.rs |
| `x-oai-attestation` | 由 host 集成的 `AttestationProvider` 生成，CLI 默认不实现 | core/src/attestation.rs |
| `Cookie` | `__cflb` / `__oailb`（Cloudflare 与边缘路由亲和） | http-client/src/chatgpt_routing_affinity.rs |

【推断】老版本 codex 用 `session_id` / `conversation_id` 命名；当前 main 已改为 `session-id` / `thread-id`。
网关用 union 模式两套都补，见 DESIGN §6.2。

## 5. 请求体（ResponsesApiRequest）

```rust
// codex-rs/codex-api/src/common.rs —— 字段顺序即序列化顺序，网关可流式读前几项做路由
pub model: String,                 // 第一个字段：网关能先看 model 再决定路由
pub stream: bool,
pub service_tier: Option<String>,  // priority / flex 等
pub input: Vec<ResponseItem>,
pub tools: Option<ResponsesApiTools>,
pub tool_choice: String,           // 恒 "auto"（core/src/client.rs）
pub parallel_tool_calls: bool,     // = prompt.parallel_tool_calls && !use_responses_lite
pub reasoning: Option<Reasoning>,  // {effort, summary}
pub store: bool,                   // core 里恒 false
pub stream_options: Option<StreamOptions>,  // {reasoning_summary_delivery: "sequential_cutoff"}
pub include: Vec<String>,          // ["reasoning.encrypted_content"(,"output.encrypted_content")]
pub prompt_cache_key: Option<String>,
pub prompt_cache_options: Option<{ttl}>,
pub text: Option<TextControls>,    // {verbosity}
pub client_metadata: Option<HashMap<String,String>>,
pub access_programs: Option<{cyber: "standard"|"daybreak_blue"|"daybreak_red"}>,
pub request_country: RequestCountry,
```

要点：

- `store: false` 固定（core/src/client.rs `ResponsesApiRequest { store: false, stream: true, .. }`）。
  所以上游不存响应，`GET /v1/responses/{id}` 没有意义。
- `include` 至少含 `reasoning.encrypted_content`；开了输出回放再加 `output.encrypted_content`。
- `input` 是 item 数组（message / reasoning / function_call / function_call_output / ...），
  不是 chat 的 messages。协议转译的全部难点在这里。
- `service_tier` 是 Codex 的 Fast 档位：模型目录的 `service_tiers` 里 `{id:"priority", name:"Fast", description:"2x speed, increased usage"}`
  （部分模型 1.5x），另有兼容字段 `additional_speed_tiers: ["fast"]`。客户端选 Fast 后请求体带
  `"service_tier":"priority"`（config 写 `"fast"` 也会归一成 `priority`；默认档不发这个字段）。
  Codex 的 Fast 开关和自定义 provider 无关（custom provider 一样发 priority）；网关透传即可，见 [fast-mode.md](fast-mode.md)。
- 图片是 content part，不是独立的顶层 item，也不是拼进 user 文本里的 base64：
  - 工具（截图脚本）返回的图在 `custom_tool_call_output.output` / `function_call_output.output` 数组里：
    `output: [{type:"input_text",...},{type:"input_image",image_url:"data:image/jpeg;base64,...",detail:"original"},...]`。
    `FunctionCallOutputBody` 序列化为字符串或 `FunctionCallOutputContentItem[]`
    （`input_text` / `input_image` / `input_audio` / `encrypted_content`）。
  - 用户发的图在 `message.content[]` 里，与 `input_text` 并列。
  - 因此估算 token 时**不能递归数所有字符串长度**：base64 会被当成文本，单张 1080p 截图就能虚增数万。
    见 [context-guard.md](context-guard.md)。

## 6. SSE 事件与 usage

事件名（codex-api/src/sse/responses.rs 的 match）：

`response.created`、`response.output_item.added`、`response.output_item.done`、
`response.output_text.delta`、`response.reasoning_summary_text.delta`、`response.reasoning_text.delta`（含 content part）、
`response.reasoning_summary_part.added`、`response.completed` / `response.incomplete`、
`response.failed`、`error`；另有 `codex.rate_limits` 事件（`parse_rate_limit_event`，rate_limits.rs）。

usage（`response.completed.response.usage`）：

```json
{
  "input_tokens": 100,
  "input_tokens_details": { "cached_tokens": 40, "cache_write_tokens": 60 },
  "output_tokens": 12,
  "output_tokens_details": { "reasoning_tokens": 5 },
  "total_tokens": 112
}
```

流结束语义：解析器在没有 `response.completed` 就关流时抛 `stream closed before response.completed`
（sse/responses.rs）。网关转发时**不能**自己造 completed 事件，否则客户端会拿到空响应。

口径提醒：rollout 里 `token_count` 事件的 `info.total_token_usage.total_tokens` 是**多次采样累加**的
计费值（一条 10 次请求的线程累加出 200,924），不代表当前上下文；判断上下文看
`last_token_usage.total_tokens`（约 32k）与 `model_context_window`。Codex 的自动压缩阈值是
`auto_compact_token_limit`（缺省 90% 窗口）。收到 `context_length_exceeded` 时 codex 会
`set_total_tokens_full`（把线程标成满窗口），所以网关不要抢在自动压缩前返回这个错误。

## 7. 错误分类（网关冷却策略的依据）

响应头里可用的诊断位：`x-request-id`、`x-oai-request-id`、`cf-ray`、`x-openai-authorization-error`、
`x-error-json`（base64 的 JSON，取 `error.code`）、`x-codex-active-limit`（codex-api/src/api_bridge.rs）。

| 状态 | body / 头 | 判定 | 网关动作 |
|---|---|---|---|
| 401 | — | 凭据失效 | 刷新后重试一次；再 401 → 冷却 10 分钟 |
| 403 | body 含 `Cloudflare` + `blocked` | 出口被 CF 拦 | 冷却 30 分钟 + 标 `cloudflare` |
| 403 | `error.code = invalid_workspace_selected` / `codex_workspace_access_denied` | 工作区无权限 | 禁用账号 |
| 403 | `error.code = access_program_not_enabled` | 功能未开通 | 不换号，原样回 |
| 429 | `error.type=usage_limit_reached`（+ `plan_type`、`resets_at`、`limit_window_minutes`） | 额度耗尽 | 封印到 `resets_at` |
| 429 | `error.type=usage_not_included` | 套餐不含 | 禁用账号 |
| 429 | `insufficient_quota` / `credit_balance_exhausted` / `organization_usage_limit_exceeded` | 额度耗尽 | 封印 |
| 429 | 其他 | 限流 | 冷却 60 秒，读 `Retry-After` |
| 400 | `context_length_exceeded` | 上下文超限 | 不牵连账号，原样回 |
| 400/403 | `cyber_policy` / `bio_policy` / `misalignment_policy_violation` / `invalid_prompt` | 内容策略 | 不换号，原样回 |
| 503 | `policy_capacity_unavailable` / `server_is_overloaded` / `slow_down` | 上游容量 | 冷却 30 秒并换号 |
| 200 流内 | `response.failed.error.code` | 同表归类 | 已出字的不重试 |

## 8. 用量接口返回形状

```rust
// backend-client/src/types.rs / rate_limit_resets.rs 推导
RateLimitStatusPayload {
  plan_type,
  rate_limit: { primary_window: { used_percent, limit_window_seconds, reset_after_seconds, reset_at },
                secondary_window: {..} },
  credits: { has_credits, unlimited, balance },
  additional_rate_limits: [ { limit_name, metered_feature, rate_limit } ],
  spend_control: { reached, individual_limit: { limit, used_percent, remaining_percent, reset_at } },
  rate_limit_reached_type: { kind },
  rate_limit_reset_credits,
  account_id, user_id, rate_limit_upsell,
}
```

注意 `used_percent` 是 **0-100 的数值**（测试里 `used_percent: 42`），
不要照搬 ClaudeGate 那套 0-1 的换算陷阱；响应头 `x-codex-primary-used-percent` 同样是 0-100。

## 9. 模型目录

`{base}/models?client_version=<ver>` → `{ "models": ModelInfo[] }`，响应带 `ETag`（条件请求可用）。
ModelInfo 关键字段（codex-rs/protocol/src/openai_models.rs）：

```text
slug, display_name, description
context_window, max_context_window, auto_compact_token_limit, effective_context_window_percent
supported_reasoning_levels[], default_reasoning_level
support_verbosity, default_verbosity
visibility, supported_in_api, priority
use_responses_lite
input_modalities[]（text/image）
truncation_policy, shell_type, apply_patch_tool_type, experimental_supported_tools[]
```

`auto_compact_token_limit` 缺省由 core 按 `context_window * 90%` 推，给了也会被 clamp 到 90%。

## 10. reasoning 回放约束（粘性设计的依据）

```rust
// codex-api/src/common.rs
pub enum ReasoningRemovalReason {
    OrganizationMismatch, EndUserMismatch, ModelMismatch, PrefixMismatch, TurnBoundary, Other,
}
```

客户端在回放历史时会按这些原因剔除 reasoning 项——即密文与**组织 / 终端用户 / 模型 / 前缀**绑定。
网关换号后这些项必然被剔除（或上游直接 400），所以会话必须绑定账号。见 DESIGN §5。

## 11. 传输

- codex 用 reqwest；Windows 的代理与自定义 CA 路径显式走 rustls（http-client/src/client_tls.rs
  `#[cfg(windows)] use rustls::ClientConfig`），ALPN 走 h2。
- ChatGPT 主机的白名单：`chatgpt.com` / `chat.openai.com` / `chatgpt-staging.com` 及其子域
  （http-client/src/chatgpt_hosts.rs）。
- API 目标合法性校验：只认 `https` + 443 无 userinfo 的 OpenAI 主机（http-client/src/openai_endpoints.rs）。
  这条对网关的意义：客户端如果被配置成明文 http 的自定义 provider，是**另一条代码路径**（不校验），
  所以本地反代接 `http://127.0.0.1` 可行。
- 另有 responses-over-WebSocket 传输（codex-api/src/endpoint/responses_websocket.rs，
  beta 头 `responses_websockets=2026-02-06`），第一版网关不支持。

## 12. 观测与遥测（不是隐写，是显式上报）

| 通道 | 内容 | 走向 |
|---|---|---|
| `client_metadata`（body） | turn metadata、ws 计时等 | 上游 |
| `x-codex-turn-metadata`（头） | `thread_source` 等 JSON | 上游 |
| otel exporter | 独立的 OTLP 上报，不走推理链路 | 与网关无关 |
| `x-codex-installation-id` | 安装 ID | 上游 |

没有 Claude Code 那种"把中国时区/命中域名藏进撇号"的手法。要治理的是
"第三方客户端冒充不彻底"和"归因字段包含本机信息"两类问题，见 DESIGN §7。

## 13. 生图（images）

来源：`codex-rs/codex-api/src/images.rs`（请求/响应类型）与
`codex-rs/codex-api/src/endpoint/images.rs`（客户端实现，460 行）。

**端点**：`POST {provider_base}/images/generations` 与 `POST {provider_base}/images/edits`。
provider_base 与 `/responses` 完全同一个（ChatGPT 订阅号就是 `https://chatgpt.com/backend-api/codex`），
所以真实 URL 是 `.../backend-api/codex/images/generations`。

**请求体是 JSON，不是 multipart**：

```jsonc
{
  "model": "...",                 // 必填
  "prompt": "...",                // 必填
  "n": 1,
  "quality": "low|medium|high|auto",
  "size": "1024x1536",
  "background": "transparent|opaque|auto",
  "output_format": "png",         // gif 时同层带 frame_count / frame_duration_ms
  "images": [ /* 仅 edits：ImageReference，inline image_url 或 file */ ]
}
```

**响应**：

```jsonc
{
  "created": 1778832973,
  "data": [{ "b64_json": "...", "generation_id": "...", "image_metadata": {} }],
  "background": "opaque", "quality": "medium", "size": "1024x1536",
  "usage": { "input_tokens": 1474, "output_tokens": 1372, ... }
}
```

额外响应头：`x-codex-imagegen-request-id`（失败时用来定位上游图片请求）。

**模型 id 是哪来的（源码核实）**：`codex-rs/ext/image-generation/src/tool.rs:70` 里是一个**编译期常量**：

```rust
const IMAGE_MODEL: &str = "gpt-image-2";
```

generate 与 edit 两条路径都用它（同文件 536 / 586 行），默认参数是
`quality: Auto`、`size: "auto"`、`background` 由工具参数推导、`n: None`。
也就是说 **codex 客户端不会去 /models 查生图模型，也不会让模型自己挑** —— 它就是写死的 `gpt-image-2`。
（skill 文档里提到 `gpt-image-1.5` 是"真透明输出的回退路径"，属于 CLI 兜底。）

**为什么 `/models` 里没有 image 模型**：生图属于独立命名空间
`image_gen`（`codex-rs/config/src/types.rs` 的 `ImageGenerationSettings { provider, http_client_factory, gif_enabled, deferred }`，
`NAMESPACE = "image_gen"`），有自己的 provider 配置；`/models` 只列**推理模型**
（slug / context_window / supported_reasoning_levels …）。所以模型 id（如 `gpt-image-1`）
必须由配置显式给出，不能从模型目录推导。

**两种触发方式**：

1. 独立工具 `imagegen`（`core/src/tools/spec_plan.rs`：`IMAGEGEN_TOOL_NAME = "imagegen"`）→ 客户端自己调 ImagesClient；
2. hosted 工具：上游在 `/responses` 的流里回 `image_generation_call` 项（`protocol/src/models.rs`）。

**网关怎么处理**（`apps/server/routes/images.ts`）：

- **白名单**：只放行 `imageModels` 里列出的 model id（默认 `gpt-image-2,gpt-image-1.5,gpt-image-1`），
  其它 id 直接 404 `model_not_found` 并在 message 里列出允许值 —— 不把调用方随手写的字符串转发给上游；
- `/v1/images/generations` 与 `/v1/images/edits` 透传到上面同一个 URL；
- 模型取请求里的 `model`，缺省用配置 `imageModel`（默认 `gpt-image-1`）；
- **不做 `/models` 白名单校验**（列表里根本没有它），只受 `modelDisabled` 影响；
- 非流式、默认 900s 超时、不提前吐字节（提前 200 会把上游真实错误变成"坏图"）；
- edits 同时兼容 multipart（OpenAI SDK 风格）和 codex 的 JSON 形式。
