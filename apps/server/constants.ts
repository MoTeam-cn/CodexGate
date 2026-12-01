/**
 * 上游常量。全部集中在这里：Codex 迭代快，契约漂移只改这一个文件。
 * 事实来源见 docs/codex-wire.md（每条都标了 openai/codex 源码路径）。
 */

/**
 * 对齐基准：npm 上 @openai/codex 的最新版（bin/codex.js 只是启动器，
 * 真正发包的是它 spawn 的平台原生二进制 —— 所以指纹是 reqwest + rustls，不是 Node 的）。
 * 抓到的版本：npm @openai/codex 0.172.0
 */
export const CODEX_CLI_VERSION = "0.172.0";
export const CODEX_VERSION = CODEX_CLI_VERSION;

/** OpenAI 官方 provider 常量（codex-rs/model-provider-info/src/lib.rs） */
export const CHATGPT_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";
export const OPENAI_API_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_ORIGINATOR = "codex_cli_rs";

/** OAuth（codex-rs/login/src/server.rs、auth/manager.rs） */
export const OAUTH_ISSUER = "https://auth.openai.com";
export const OAUTH_AUTHORIZE_URL = OAUTH_ISSUER + "/oauth/authorize";
export const OAUTH_TOKEN_URL = OAUTH_ISSUER + "/oauth/token";
export const OAUTH_REVOKE_URL = OAUTH_ISSUER + "/oauth/revoke";
export const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const OAUTH_CALLBACK_PATH = "/auth/callback";
export const OAUTH_DEFAULT_PORT = 1455;

/** 头名 */
export const H = {
  authorization: "authorization",
  accountId: "chatgpt-account-id",
  originator: "originator",
  userAgent: "user-agent",
  sessionId: "session-id",
  threadId: "thread-id",
  sessionIdLegacy: "session_id",
  conversationId: "conversation_id",
  clientRequestId: "x-client-request-id",
  codexExclude: "x-codex-exclude",
  codexBetaFeatures: "x-codex-beta-features",
  codexTurnState: "x-codex-turn-state",
  codexRoutingHint: "x-codex-routing-hint",
  codexWindowId: "x-codex-window-id",
  codexInstallationId: "x-codex-installation-id",
  codexParentThreadId: "x-codex-parent-thread-id",
  codexTurnMetadata: "x-codex-turn-metadata",
  codexImagegenRequestId: "x-codex-imagegen-request-id",
  openaiSubagent: "x-openai-subagent",
  openaiBeta: "OpenAI-Beta",
  openaiFedramp: "X-OpenAI-Fedramp",
  residency: "x-openai-internal-codex-residency",
  attestation: "x-oai-attestation"
} as const;

/** 上游响应里能识别"这是真 Codex 引擎"的头前缀 */
export const CODEX_ENGINE_HEADER_PREFIX = "x-codex-";

/** 限流响应头族（codex-api/src/rate_limits.rs） */
export const RL = {
  primaryUsed: "x-codex-primary-used-percent",
  primaryWindow: "x-codex-primary-window-minutes",
  primaryResetAt: "x-codex-primary-reset-at",
  secondaryUsed: "x-codex-secondary-used-percent",
  secondaryWindow: "x-codex-secondary-window-minutes",
  secondaryResetAt: "x-codex-secondary-reset-at",
  creditsHas: "x-codex-credits-has-credits",
  creditsUnlimited: "x-codex-credits-unlimited",
  creditsBalance: "x-codex-credits-balance",
  reachedType: "x-codex-rate-limit-reached-type",
  activeLimit: "x-codex-active-limit",
  promo: "x-codex-promo-message"
} as const;

/** 逐跳头：转发时丢掉 */
export const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te",
  "trailer", "transfer-encoding", "upgrade", "host", "content-length"
]);

/** 响应头不往客户端透传的（安全 / 无意义） */
export const RESPONSE_DROP_HEADERS = new Set([
  "set-cookie", "alt-svc", "cf-ray", "cf-cache-status", "server-timing",
  "strict-transport-security", "content-security-policy"
]);

/** 客户端凭据头，转发前一律剥掉再换成账号的 */
export const AUTH_HEADER_NAMES = new Set(["authorization", "x-api-key", "chatgpt-account-id", "openai-organization", "openai-project"]);

/**
 * rustls 默认套件表，顺序与 rustls DEFAULT_CIPHER_SUITES 一致：
 *   1.3 段：AES256_GCM → AES128_GCM → CHACHA20
 *   1.2 段：先 ECDSA 三项，再 RSA 三项，CHACHA 各排在本族末尾
 * 不导任何 CBC/SHA1 套件（rustls 根本不支持）。
 * 传 "default"/"node" 退回 Node 自带默认。
 */
export const RUSTLS_CIPHERS = [
  "TLS_AES_256_GCM_SHA384",
  "TLS_AES_128_GCM_SHA256",
  "TLS_CHACHA20_POLY1305_SHA256",
  "ECDHE-ECDSA-AES256-GCM-SHA384",
  "ECDHE-ECDSA-AES128-GCM-SHA256",
  "ECDHE-ECDSA-CHACHA20-POLY1305",
  "ECDHE-RSA-AES256-GCM-SHA384",
  "ECDHE-RSA-AES128-GCM-SHA256",
  "ECDHE-RSA-CHACHA20-POLY1305"
].join(":");

/** rustls(aws-lc-rs provider) 的 supported_groups 顺序；混合后量子组排第一 */
export const RUSTLS_ECDH_GROUPS = "X25519MLKEM768:X25519:P-256:P-384";

/** rustls(aws-lc-rs) 的 signature_algorithms 顺序（OpenSSL 名字写法） */
export const RUSTLS_SIGALGS = [
  "ECDSA+SHA256", "ECDSA+SHA384", "ECDSA+SHA512", "ed25519",
  "RSA-PSS+SHA256", "RSA-PSS+SHA384", "RSA-PSS+SHA512",
  "RSA+SHA256", "RSA+SHA384", "RSA+SHA512"
].join(":");

/**
 * reqwest 开了 gzip + zstd 两个 decompress feature（codex-http-client 的依赖就是这么写的），
 * 所以真 codex 发的 accept-encoding 是 "gzip, zstd" —— 不是浏览器那串 br/deflate。
 */
export const CODEX_ACCEPT_ENCODING = "gzip, zstd";

/** reqwest 默认 ALPN（http2 feature 打开时）：h2 优先，回落 http/1.1 */
export const RUSTLS_ALPN = "h2,http/1.1";

/** 默认 UA 模板：{originator}/{ver} ({os} {osver}; {arch}) {term} */
export const DEFAULT_UA_TERM = "vscode/1.104.0";
export const DEFAULT_OS = "Windows 11";
export const DEFAULT_ARCH = "x86_64";

/** 上游错误码（codex-api/src/api_bridge.rs） */
export const ERR = {
  usageLimitReached: "usage_limit_reached",
  usageNotIncluded: "usage_not_included",
  insufficientQuota: "insufficient_quota",
  creditBalanceExhausted: "credit_balance_exhausted",
  organizationUsageLimit: "organization_usage_limit_exceeded",
  contextExceeded: "context_length_exceeded",
  cyberPolicy: "cyber_policy",
  bioPolicy: "bio_policy",
  misalignment: "misalignment_policy_violation",
  invalidPrompt: "invalid_prompt",
  workspaceDenied: "invalid_workspace_selected",
  workspaceAccessDenied: "codex_workspace_access_denied",
  accessProgram: "access_program_not_enabled",
  serverOverloaded: "server_is_overloaded",
  policyCapacity: "policy_capacity_unavailable",
  slowDown: "slow_down",
  modelNotFound: "model_not_found",
  modelMismatch: "model_mismatch",
  gatewayAuth: "invalid_api_key",
  gatewayLimit: "rate_limit_exceeded",
  sessionBound: "session_bound_account_unavailable",
  unsupportedTransport: "unsupported_transport",
  clientIdentity: "invalid_client_identity"
} as const;

/** 不牵连账号的客户端错误码 */
export const CLIENT_SIDE_CODES = new Set<string>([
  ERR.contextExceeded, ERR.cyberPolicy, ERR.bioPolicy, ERR.misalignment,
  ERR.invalidPrompt, ERR.modelNotFound, ERR.accessProgram, ERR.workspaceDenied, ERR.workspaceAccessDenied
]);

/** 默认模型别名归一族：审计比对时把变体折叠（UI 的"变体/不匹配"两级判定） */
export const MODEL_VARIANT_SUFFIXES: RegExp[] = [
  /-latest$/i,
  /-\d{4}-\d{2}-\d{2}$/i,
  /-\d{8}$/i
];

/** 引擎指纹默认信号表（入站/出站共用，AND 组合、行内 OR） */
export const DEFAULT_ENGINE_SIGNALS = [
  { type: "header_prefix", match: ["x-codex-"], required: true },
  { type: "header_exact", match: ["session-id", "session_id"], required: false },
  { type: "header_exact", match: ["thread-id", "thread_id"], required: false },
  { type: "body_path", match: ["client_metadata.x-codex-window-id", "client_metadata.x-codex-installation-id"], required: false }
] as const;
