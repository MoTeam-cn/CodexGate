export type GuardMode = "strict" | "lenient" | "off";
export type HeaderMode = "canonical" | "union" | "off";
export type StegoMode = "block" | "strip" | "log" | "off";
export type ContextMode = "block" | "log" | "off";
export type ReasoningConflict = "strict" | "strip" | "off";
export type ModelAuditMode = "log" | "block" | "off";
export type FingerprintMode = "off" | "device" | "session" | "full";
export type AccountStatus = "active" | "error" | "disabled" | "exhausted";
export type AuthMode = "oauth" | "api_key";

export interface Config {
  port: number;
  host: string;
  publicUrl: string;
  dataDir: string;
  secret: string;

  upstreamBase: string;
  upstreamProxy: string;
  transportAlpn: string;
  tlsMin: string;
  tlsMax: string;
  tlsCiphers: string;
  tlsEcdhCurve: string;
  tlsSigalgs: string;
  /** off = 我们自己握手；terminated = 由代理（rustls 边车）握手，我们只跑明文协议 */
  proxyTls: "off" | "terminated";
  bodyNormalize: "canonical" | "off";
  egressBlockLoc: string[];
  maxSockets: number;
  upstreamTimeoutMs: number;
  sseIdleTimeoutMs: number;
  imageTimeoutMs: number;
  maxBodyBytes: number;
  shutdownGraceMs: number;

  ipCheckMode: "off" | "warn" | "block";
  ipCheckUrl: string;

  guardMode: GuardMode;
  guardRequire: string[];
  injectMissing: boolean;
  headerMode: HeaderMode;
  fingerprintOriginator: string;
  fingerprintUaVersion: string;
  fingerprintOs: string;
  fingerprintArch: string;
  fingerprintTerm: string;
  fingerprintMode: FingerprintMode;
  sessionStickyTtlSec: number;
  reasoningConflict: ReasoningConflict;
  telemetryInspect: StegoMode;

  modelValidation: "strict" | "off";
  modelDisabled: string[];
  contextGuard: ContextMode;
  contextHeadroom: number;
  /** 管理面板挂载路径，例如 /panel、/manage/x（默认 /panel） */
  panelPath: string;
  /** 更新检查：仓库（owner/repo） */
  updateRepo: string;
  /** 更新检查：GitHub API 基址（国内可换成镜像，如 https://api.kkgithub.com） */
  updateApiBase: string;
  /** 更新检查：服务端查询是否走 upstreamProxy（默认 true） */
  updateUseProxy: boolean;
  /** 更新检查：服务端结果缓存秒数（默认 6 小时） */
  updateCacheSec: number;
  imageModel: string;
  /** 允许转发的生图模型 id 白名单（/models 里没有，只能显式配置） */
  imageModels: string[];

  modelAuditMode: ModelAuditMode;
  modelAuditAlertPct: number;
  engineSignals: EngineSignal[];
  probeEnabled: boolean;
  probeIntervalSec: number;

  /** 自用模式：错误信息里是否附带内部指引（默认关，别把配置变量名教给外人） */
  selfUseMode: boolean;
  /** 非流式请求策略：reject（默认，直接 400）/ aggregate（网关聚合成 JSON） */
  streamPolicy: "reject" | "aggregate";
  tokenAutoRefresh: boolean;
  tokenRefreshIntervalSec: number;
  tokenRefreshLeadSec: number;
  usagePollSec: number;

  adminToken: string;
  oauthCallbackPort: number;
  logLevel: "debug" | "info" | "warn" | "error";
}

export interface EngineSignal {
  type: "header_exact" | "header_prefix" | "body_path";
  match: string[];
  required: boolean;
}

export interface Account {
  id: number;
  name: string;
  email: string | null;
  planType: string | null;
  accountId: string | null;
  /** ChatGPT 用户 id：同一工作区里不同账号靠它区分 */
  userId: string | null;
  authMode: AuthMode;
  accessToken: string | null;
  refreshToken: string | null;
  idToken: string | null;
  apiKey: string | null;
  status: AccountStatus;
  weight: number;
  disabledReason: string | null;
  cooldownUntil: number;
  exhaustedUntil: number;
  primaryUsed: number | null;
  primaryWindowMin: number | null;
  primaryResetAt: number | null;
  secondaryUsed: number | null;
  secondaryWindowMin: number | null;
  secondaryResetAt: number | null;
  creditsBalance: string | null;
  creditsUnlimited: boolean | null;
  usageCheckedAt: number | null;
  usageRaw: string | null;
  /** 规范化后的用量快照（JSON：窗口/额度/模型可用性/重置券） */
  usageNorm: string | null;
  usageError: string | null;
  fingerprintSeed: string | null;
  /** 这个账号承接哪些接口（空 = 全开） */
  protocols: string[];
  createdAt: number;
  updatedAt: number;
  lastRefresh: number;
  lastError: string | null;
  lastErrorAt: number | null;
  inflight: number;
}

export interface ApiKey {
  id: number;
  name: string;
  prefix: string;
  hash: string;
  enabled: boolean;
  useCodexFingerprint: boolean;
  reasoningConflict: ReasoningConflict | null;
  modelAllow: string[];
  /** 这个 Key 能调哪些接口（空 = 全开） */
  protocols: string[];
  rpm: number;
  dailyTokens: number;
  passthroughKey: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface AuthState {
  kind: "key" | "admin";
  apiKey: ApiKey | null;
  raw: string;
}

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface AuditResult {
  sentModel: string;
  responseModel: string;
  verdict: "match" | "variant" | "mismatch" | "unknown";
  conflict: boolean;
  engineOk: boolean | null;
  serviceTier: string;
}

export interface RequestLogRow {
  reqId: string;
  ts: number;
  protocol: string;
  model: string;
  sentModel: string;
  responseModel: string;
  modelAudit: string;
  engineOk: number | null;
  accountId: number | null;
  keyId: number | null;
  sessionId: string;
  threadId: string;
  status: number;
  outcome: string;
  errorCode: string;
  latencyMs: number;
  /** 首字耗时（毫秒）：请求开始 → 第一个内容增量；非流式拿不到就是 null */
  ttftMs?: number | null;
  usage: TokenUsage;
  reasoningStripped: number;
  clientIp: string;
  userAgent: string;
  detail: string;
  serviceTier: string;
  reasoningEffort: string;
  promptFingerprint: string;
}
