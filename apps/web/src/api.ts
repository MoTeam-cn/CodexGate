import { netBegin, netEnd } from "./composables/useNetActivity.ts";

/** 面板 API：所有数据都从 /panel/api?action=... 取，令牌放 localStorage */
const TOKEN_KEY = "cgw_admin_token";

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) ?? "";
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token.trim());
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

export class UnauthorizedError extends Error {
  constructor() {
    super("面板密钥无效");
  }
}

export async function call<T = any>(action: string, body?: unknown): Promise<T> {
  netBegin();
  try {
    return await callInner<T>(action, body);
  } finally {
    netEnd();
  }
}

async function callInner<T = any>(action: string, body?: unknown): Promise<T> {
  const init: RequestInit = {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-admin-token": getToken() }
  };
  if (body !== undefined) {
    (init.headers as Record<string, string>)["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch("/panel/api?action=" + encodeURIComponent(action), init);
  if (res.status === 401) throw new UnauthorizedError();
  const text = await res.text();
  let data: any;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error("接口返回非 JSON：" + text.slice(0, 120));
  }
  if (res.status >= 400 && !data?.ok) {
    throw new Error(data?.error?.message ?? data?.message ?? "请求失败 " + res.status);
  }
  return data as T;
}

export async function callQuery<T = any>(action: string, query: Record<string, string | number | undefined>): Promise<T> {
  netBegin();
  try {
    return await callQueryInner<T>(action, query);
  } finally {
    netEnd();
  }
}

async function callQueryInner<T = any>(action: string, query: Record<string, string | number | undefined>): Promise<T> {
  const qs = new URLSearchParams({ action });
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") qs.set(k, String(v));
  const res = await fetch("/panel/api?" + qs.toString(), { headers: { "x-admin-token": getToken() } });
  if (res.status === 401) throw new UnauthorizedError();
  const data = await res.json();
  if (res.status >= 400) throw new Error(data?.error?.message ?? data?.message ?? "请求失败 " + res.status);
  return data as T;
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
  /** 真的向上游发一次 /images/generations，确认模型 id 与账号权限 */
  test: (model: string, accountId?: number) =>
    call<ImageProbeResult>("image.test", accountId ? { model, accountId } : { model })
};

export const models = {
  list: (accountId?: number) => callQuery<ModelListPayload>("models", accountId ? { accountId } : {}),
  refresh: (accountId?: number) => call<{ ok: boolean; count: number; message: string; tookMs?: number; models: ModelListPayload }>("models.refresh", accountId ? { accountId } : {}),
  probe: (id: number, model: string) => call<ProbeRow>("account.probe", { id, model })
};

export interface OverviewData {
  accounts: { total: number; active: number; exhausted: number; error: number };
  keys: number;
  sticky: number;
  audit: Array<{ audit: string; count: number }>;
  tokens: { requests: number; input: number; output: number; cached: number; reasoning: number };
  models: { count: number; fetchedAt: number; stale: boolean };
  now: number;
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
  return new Date(sec * 1000).toLocaleString("zh-CN", { hour12: false });
}

export function pct(v: number | null | undefined): string {
  if (v === null || v === undefined) return "-";
  return (Math.round(v * 10) / 10) + "%";
}
