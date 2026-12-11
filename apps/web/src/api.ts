import { tSrc } from "@/i18n/index.ts";
import { netBegin, netEnd } from "@/composables/useNetActivity.ts";
import { locale } from "@/i18n/index.ts";
import { ChannelError, authApi, dropChannel, ensureChannel, forgetPin, getBackend, getFingerprint, getPinnedFingerprint, getTicket, secureCall, setTicket, setTransport } from "@/crypto/channel.ts";

/**
 * 面板 API 客户端。
 *
 * 传输全部走 /api 的加密信封（见 crypto/channel.ts）：
 * 请求体里有 action / query / body，响应也是密文。**没有任何明文令牌头**。
 * 认证靠握手后签发的持久票据（localStorage），口令只在初始化/登录时出现一次。
 */
export { authApi, dropChannel, ensureChannel, forgetPin, getBackend, getFingerprint, getPinnedFingerprint, getTicket, setTicket, setTransport };

export class UnauthorizedError extends Error {
  constructor(message = tSrc("需要登录面板")) {
    super(message);
  }
}

/** 403：有身份但不允许做这个操作（票据被吊销等） */
export class ForbiddenError extends Error {
  constructor(message = tSrc("没有访问权限")) {
    super(message);
  }
}

/** 未初始化：前端要切到初始化页 */
export class NotInitializedError extends Error {
  constructor() {
    super(tSrc("系统还没初始化"));
  }
}

function toError(e: unknown): Error {
  if (e instanceof ChannelError) {
    if (e.code === "login_required" || e.code === "unauthorized") return new UnauthorizedError(e.message);
    if (e.code === "ticket_revoked" || e.code === "forbidden") {
      window.dispatchEvent(new CustomEvent("cgw:forbidden", { detail: e.message }));
      return new ForbiddenError(e.message);
    }
    if (e.code === "not_initialized") return new NotInitializedError();
    return new Error(e.message);
  }
  return e instanceof Error ? e : new Error(String(e));
}

async function secure<T>(action: string, body?: unknown, query?: Record<string, unknown>): Promise<T> {
  try {
    return (await secureCall({ action, body, query })) as T;
  } catch (e) {
    throw toError(e);
  }
}

export async function call<T = any>(action: string, body?: unknown): Promise<T> {
  netBegin();
  try {
    return await secure<T>(action, body);
  } finally {
    netEnd();
  }
}

export async function callQuery<T = any>(action: string, query: Record<string, string | number | undefined>): Promise<T> {
  netBegin();
  try {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") clean[k] = v;
    return await secure<T>(action, undefined, clean);
  } finally {
    netEnd();
  }
}

export interface OAuthResult {
  ok: boolean;
  message: string;
  accountId?: number;
  created?: boolean;
  at: number;
}

export const oauth = {
  begin: (mode: "auto" | "manual" = "auto") =>
    call<{ url: string; redirectUri: string; mode: string; pending: number }>("account.oauth.begin", { mode }),
  status: () => call<{ status: OAuthResult | null; pending: number }>("account.oauth.status"),
  submit: (input: string, state = "") => call<OAuthResult>("account.oauth.callback", { input, state }),
  cancel: () => call<{ ok: boolean }>("account.oauth.cancel", {})
};

export interface SettingsPayload {
  version?: string;
  hot: Record<string, any>;
  restart: Record<string, any>;
  hotKeys: string[];
  restartKeys: string[];
  configPath: string;
  overridden: string[];
  egressBlocked: boolean;
  stored: Record<string, string>;
}

export interface NetTestStep { name: string; ok: boolean; ms: number; detail: string }
export interface NetTestResult {
  ok: boolean;
  proxy: string;
  steps: NetTestStep[];
  proxied: { ip: string; loc: string; colo: string; tls: string } | null;
  direct: { ip: string; loc: string; colo: string } | null;
  verdict: string;
}

export const net = {
  test: (proxy?: string) => call<NetTestResult>("net.test", proxy === undefined ? {} : { proxy })
};

export interface ImageProbeResult {
  ok: boolean;
  model: string;
  accountId: number | null;
  status: number;
  latencyMs: number;
  bytes: number;
  format: string | null;
  message: string;
}

export interface ModelInfo {
  slug: string;
  displayName: string;
  contextWindow: number;
  maxContextWindow?: number;
  autoCompactTokenLimit?: number;
  effectivePercent?: number;
  reasoning?: string[];
}
export interface ModelListPayload { models: ModelInfo[]; fetchedAt: number; source: string }

export const image = {
  /**
   * 真的向上游发一次 /images/generations，确认模型 id 与账号权限。
   * 生图几十秒很正常（尤其套了 CDN），所以这里只**起任务**，结果靠 taskStatus 轮询。
   */
  test: (model: string, accountId?: number) =>
    call<{ ok: boolean; taskId: string; status: string; model: string; accountId: number | null }>(
      "image.test",
      accountId ? { model, accountId } : { model }
    )
};

export interface PanelTask<T = any> {
  id: string;
  kind: string;
  status: "running" | "done" | "error";
  startedAt: number;
  finishedAt: number | null;
  result: T | null;
  error: string | null;
}

/** 轮询后台任务（生图自检这类几十秒的动作） */
export const taskStatus = <T = any>(id: string) => callQuery<PanelTask<T>>("task.status", { id });

export const models = {
  list: (accountId?: number) => callQuery<ModelListPayload>("models", accountId ? { accountId } : {}),
  refresh: (accountId?: number) => call<{ ok: boolean; count: number; message: string; tookMs?: number; models: ModelListPayload }>("models.refresh", accountId ? { accountId } : {}),
  probe: (id: number, model: string) => call<ProbeRow>("account.probe", { id, model })
};

export interface OverviewData {
  version?: string;
  accounts: { total: number; active: number; exhausted: number; error: number };
  keys: number;
  sticky: number;
  audit: Array<{ audit: string; count: number }>;
  tokens: { requests: number; input: number; output: number; cached: number; reasoning: number };
  models: { count: number; fetchedAt: number; stale: boolean };
  now: number;
}

export interface TokenInfo {
  state: "ok" | "expiring" | "expired" | "static";
  expiresAt: number | null;
  secondsLeft: number | null;
  refreshable: boolean;
  lastRefresh: number;
}

export interface AccountRow {
  id: number;
  name: string;
  email: string | null;
  planType: string | null;
  accountId: string | null;
  authMode: string;
  status: string;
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
  usageError: string | null;
  lastError: string | null;
  lastErrorAt?: number | null;
  lastRefresh?: number;
  /** 令牌健康：状态 / 过期时间 / 剩余秒数 / 能否刷新 */
  token?: TokenInfo | null;
  /** 账号级接口白名单（空 = 全部接口） */
  protocols?: string[];
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
  hasApiKey: boolean;
  usage: AccountUsage | null;
}

export interface AccountUsage {
  email: string | null;
  accountId: string | null;
  userId: string | null;
  planType: string | null;
  allowed: boolean | null;
  limitReached: boolean | null;
  rateLimitReachedType: string | null;
  primary: { usedPercent: number | null; windowSec: number | null; windowMin: number | null; resetAt: number | null; resetAfterSec: number | null };
  secondary: { usedPercent: number | null; windowSec: number | null; windowMin: number | null; resetAt: number | null; resetAfterSec: number | null };
  credits: { hasCredits: boolean | null; unlimited: boolean | null; balance: number | null; overageLimitReached: boolean | null };
  spendControl: { reached: boolean | null; individualLimit: number | null };
  resetCredits: { availableCount: number | null; applicableAvailableCount: number | null };
  models: Array<{ name: string; available: boolean | null; availableAt: number | null; creditsWouldEnable: boolean | null }>;
  fetchedAt: number;
}

export interface ProbeRow {
  accountId: number;
  model?: string;
  servedModel?: string;
  ttftMs?: number;
  at: number;
  ok: boolean;
  latencyMs: number;
  status: number;
  degraded: boolean;
  message: string;
  expected: string;
  got: string;
}

export interface KeyRow {
  id: number;
  name: string;
  prefix: string;
  enabled: boolean;
  useCodexFingerprint: boolean;
  reasoningConflict: string | null;
  modelAllow: string[];
  /** 接口白名单（空 = 全部接口） */
  protocols: string[];
  rpm: number;
  dailyTokens: number;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface LogRow {
  id: number;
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
  /** 首字耗时（毫秒）；非流式或没测到就是 null */
  ttftMs: number | null;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  reasoningStripped: number;
  clientIp: string;
  userAgent: string;
  detail: string;
  serviceTier: string;
  reasoningEffort: string;
  promptFingerprint: string;
}

export function fmtTime(sec: number | null | undefined): string {
  if (!sec) return "-";
  /* 时间格式也跟着语言走 */
  const tag = locale.value === "zh" ? "zh-CN" : "en-US";
  return new Date(sec * 1000).toLocaleString(tag, { hour12: false });
}

export function pct(v: number | null | undefined): string {
  if (v === null || v === undefined) return "-";
  return (Math.round(v * 10) / 10) + "%";
}
