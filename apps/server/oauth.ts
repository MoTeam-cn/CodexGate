import crypto from "node:crypto";
import http from "node:http";
import { URL } from "node:url";
import {
  OAUTH_AUTHORIZE_URL, OAUTH_CALLBACK_PATH, OAUTH_CLIENT_ID, OAUTH_TOKEN_URL, OAUTH_REVOKE_URL
} from "#server/constants.ts";
import { base64url, decodeJwtPayload, sha256 } from "#server/utils.ts";
import { requestBuffer } from "#server/net/request.ts";
import { createDirectAgent, createUpstreamAgent } from "#server/net/proxy.ts";
import type { Config } from "#server/types.ts";
import type { Logger } from "#server/logger.ts";

export interface IdTokenInfo {
  /** 账号昵称（id_token 的 name/given_name），没有才退回邮箱 */
  name?: string | null;
  email: string | null;
  planType: string | null;
  accountId: string | null;
  userId: string | null;
  isFedramp: boolean;
}

export function parseIdToken(idToken: string | null | undefined): IdTokenInfo {
  const empty: IdTokenInfo = { name: null, email: null, planType: null, accountId: null, userId: null, isFedramp: false };
  if (!idToken) return empty;
  const claims = decodeJwtPayload(idToken);
  if (!claims) return empty;
  const auth = claims["https://api.openai.com/auth"] ?? {};
  const profile = claims["https://api.openai.com/profile"] ?? {};
  const nickname = claims.name ?? claims.preferred_username ?? claims.nickname ?? profile.name ?? null;
  return {
    name: typeof nickname === "string" && nickname.trim() ? String(nickname).trim() : null,
    email: claims.email ?? profile.email ?? null,
    planType: typeof auth.chatgpt_plan_type === "string" ? auth.chatgpt_plan_type : (auth.chatgpt_plan_type ? String(auth.chatgpt_plan_type) : null),
    accountId: typeof auth.chatgpt_account_id === "string" ? auth.chatgpt_account_id : null,
    userId: typeof auth.chatgpt_user_id === "string" ? auth.chatgpt_user_id : (typeof auth.user_id === "string" ? auth.user_id : null),
    isFedramp: auth.chatgpt_account_is_fedramp === true
  };
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
}

/** refresh_token 已永久失效的 OAuth 错误码：再重试也不会有结果，只能重新登录 */
export const DEAD_REFRESH_CODES = [
  "invalid_refresh_token",
  "refresh_token_reused",
  "refresh_token_expired",
  "token_revoked",
  "token_expired",
  "invalid_grant",
  "invalid_token",
  "expired_token"
];

export interface OAuthErrorInfo {
  code: string;
  message: string;
}

/**
 * 解析 OAuth / 上游的 JSON 错误体。
 * OpenAI 的 error 既可能是字符串（标准 OAuth：{"error":"invalid_grant"}），
 * 也可能是对象（{"error":{"message":"...","type":"...","code":"invalid_refresh_token"}}）。
 * 以前直接 String(j.error) 会得到 "[object Object]"，错误码丢失 → 失效判定失效 → 死 refresh_token 被反复重试。
 */
export function parseOAuthError(raw: string): OAuthErrorInfo {
  const text = String(raw ?? "");
  try {
    const j: any = JSON.parse(text);
    const e = j?.error;
    const obj = e && typeof e === "object" ? e : null;
    const code = String((obj?.code ?? obj?.type ?? (typeof e === "string" ? e : "") ?? "") || "").trim();
    const message = String((obj?.message ?? j?.error_description ?? j?.message ?? (typeof e === "string" ? e : "") ?? "") || "").trim();
    if (code || message) return { code, message };
  } catch { /* 不是 JSON（可能是 CF 页面） */ }
  return { code: "", message: text.trim().slice(0, 300) };
}

/**
 * 这个刷新失败是不是"refresh_token 已经死了"（永久失效）。
 * 优先看 oauthCode（解析错误体得到的 code），再看 message/body 文本兜底。
 * 网络错误、5xx、超时没有这些码 → 返回 false（临时错误，继续重试）。
 */
export function isDeadRefreshError(e: unknown): boolean {
  const anyErr = e as any;
  const code = String(anyErr?.oauthCode ?? "").trim().toLowerCase();
  if (code && DEAD_REFRESH_CODES.includes(code)) return true;
  /* 5xx 属于上游临时故障：哪怕正文里碰巧带关键词，也按临时错误重试 */
  if (typeof anyErr?.status === "number" && anyErr.status >= 500) return false;
  const text = String(anyErr?.message ?? e ?? "") + " " + String(anyErr?.body ?? "");
  return /invalid[\s_-]?refresh[\s_-]?token|refresh[\s_-]?token[\s_-]?(reused|expired|revoked|invalid)|invalid[\s_-]?grant|invalid[\s_-]?token|expired[\s_-]?token|token[\s_-]?(revoked|expired)|revoked/i.test(text);
}

/** 统一构造 OAuth HTTP 错误：message 可读、oauthCode 带准确错误码、body 留证据 */
export function oauthHttpError(prefix: string, status: number, text: string, extra: Record<string, unknown> = {}): Error {
  const info = parseOAuthError(text);
  const detail = [info.code, info.message].filter(Boolean).join(": ");
  const err = new Error(prefix + ": HTTP " + status + (detail ? " " + detail : "")) as any;
  err.oauthCode = info.code;
  err.status = status;
  err.body = text.slice(0, 500);
  Object.assign(err, extra);
  return err;
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function buildAuthorizeUrl(cfg: Config, pkcePair: { challenge: string }, state: string, redirectUri: string): string {
  const u = new URL(OAUTH_AUTHORIZE_URL);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", OAUTH_CLIENT_ID);
  u.searchParams.set("redirect_uri", redirectUri);
  /* codex 的 build_authorize_url 带的 scope，缺了它换票会被拒（invalid_grant） */
  u.searchParams.set("scope", "openid profile email offline_access api.connectors.read api.connectors.invoke");
  u.searchParams.set("code_challenge", pkcePair.challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", state);
  u.searchParams.set("id_token_add_organizations", "true");
  u.searchParams.set("codex_cli_simplified_flow", "true");
  u.searchParams.set("originator", cfg.fingerprintOriginator);
  return u.toString();
}

export async function exchangeCode(cfg: Config, code: string, verifier: string, redirectUri: string): Promise<TokenSet> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: OAUTH_CLIENT_ID,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier
  }).toString();
  const t0 = Date.now();
  const res = await requestBuffer(OAUTH_TOKEN_URL, {
    cfg,
    method: "POST",
    body,
    timeoutMs: 45000,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      "user-agent": cfg.fingerprintOriginator + "/" + cfg.fingerprintUaVersion
    }
  });
  const exchangeMs = Date.now() - t0;
  const text = res.body.toString("utf8");
  if (res.status !== 200) {
    throw oauthHttpError("token exchange failed", res.status, text, { tookMs: exchangeMs });
  }
  const j = JSON.parse(text);
  if (!j.access_token) throw new Error("token exchange returned no access_token");
  return { accessToken: j.access_token, refreshToken: j.refresh_token ?? null, idToken: j.id_token ?? null, tookMs: exchangeMs } as TokenSet;
}

/** ChatGPT 刷新用 JSON 体 + refresh_reason（codex 源码就是 JSON，别用 form） */
export async function refreshAccessToken(cfg: Config, refreshToken: string, reason = "proactive_expiry"): Promise<TokenSet> {
  const body = JSON.stringify({
    grant_type: "refresh_token",
    client_id: OAUTH_CLIENT_ID,
    refresh_token: refreshToken,
    refresh_reason: reason
  });
  const res = await requestBuffer(OAUTH_TOKEN_URL, {
    cfg,
    method: "POST",
    body,
    timeoutMs: 45000,
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": cfg.fingerprintOriginator + "/" + cfg.fingerprintUaVersion
    }
  });
  const text = res.body.toString("utf8");
  if (res.status !== 200) {
    throw oauthHttpError("refresh failed", res.status, text);
  }
  const j = JSON.parse(text);
  if (!j.access_token) throw new Error("refresh returned no access_token");
  return { accessToken: j.access_token, refreshToken: j.refresh_token ?? null, idToken: j.id_token ?? null };
}

export async function revokeToken(cfg: Config, token: string): Promise<void> {
  try {
    await requestBuffer(OAUTH_REVOKE_URL, {
      cfg,
      method: "POST",
      body: JSON.stringify({ token, client_id: OAUTH_CLIENT_ID }),
      timeoutMs: 15000,
      headers: { "content-type": "application/json" }
    });
  } catch { /* 撤销失败不阻塞删除 */ }
}

/** 把上游/网络层的原始报错翻成面板能看懂的话 */
export function friendlyOAuthError(e: unknown): string {
  const anyErr = e as any;
  const msg = String(anyErr?.message ?? e ?? "");
  const code = String(anyErr?.oauthCode ?? "");
  if (code === "invalid_grant" || code === "token_expired") {
    return "连通正常，但这个 code 无效/已用过（只能用一次，约 10 分钟过期）。重新点『生成授权链接』再走一遍即可。";
  }
  if (code === "invalid_refresh_token" || code === "refresh_token_reused" || code === "refresh_token_expired" || code === "token_revoked") {
    return "refresh_token 已失效（被撤销/轮换/过期），只能重新登录该账号（重新点授权或粘贴新的 refresh_token）。";
  }
  if (code === "invalid_client" || code === "unauthorized_client") return "client_id / redirect_uri 不匹配，检查是否用了官方 client_id 与 127.0.0.1:1455 回调";
  if (/Country, region|not supported|unsupported_country/i.test(msg) || code === "unsupported_country_region_territory") {
    return "出口地区被 OpenAI 拒绝（Country not supported）。这台机器的出口在受限地区，必须给网关配 UPSTREAM_PROXY（境外出口）后重启，再做换票。";
  }
  if (/Parse Error|Expected HTTP|Unexpected token/i.test(msg)) {
    return "和 auth.openai.com 的传输出问题（HTTP/2 协商失败或代理异常），请把这条报错发我： " + msg.slice(0, 160);
  }
  if (/fetch failed|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN/i.test(msg)) return "连不上 auth.openai.com（网络或代理问题）";
  if (/HTTP 4\d\d/.test(msg)) return "上游拒绝了这次换取：" + msg.slice(0, 180);
  return msg.slice(0, 220) || "未知错误";
}

export interface OAuthLoginResult {
  ok: boolean;
  message: string;
  accountId?: number;
  created?: boolean;
  at: number;
}

export type OAuthCodeHandler = (code: string, verifier: string, redirectUri: string) => Promise<{ accountId: number; created: boolean }>;

/**
 * 本地回调服务器：只监听 127.0.0.1，端口取 OAUTH_CALLBACK_PORT（默认 1455，与官方客户端同端口）。
 * 面板点"登录"拿到 URL，用户授权后回调里直接换 token 建号，面板轮询 status。
 */
export class OAuthCallbackServer {
  private server: http.Server | null = null;
  private pending = new Map<string, { verifier: string; redirectUri: string; createdAt: number }>();
  private cfg: Config;
  private log: Logger;
  private onCode: OAuthCodeHandler;
  private last: OAuthLoginResult | null = null;

  constructor(cfg: Config, log: Logger, onCode: OAuthCodeHandler) {
    this.cfg = cfg;
    this.log = log;
    this.onCode = onCode;
  }

  private async ensureServer(): Promise<number> {
    if (this.server) {
      const addr = this.server.address();
      return typeof addr === "object" && addr ? addr.port : this.cfg.oauthCallbackPort;
    }
    const server = http.createServer((req, res) => { void this.handle(req, res); });
    /* 1455 被官方 CLI 占用时回落 1457（codex 自己也是这个顺序） */
    const ports = [this.cfg.oauthCallbackPort, 1457, 0];
    let lastErr: any = null;
    for (const p of ports) {
      try {
        await new Promise<void>((resolve, reject) => {
          const onErr = (e: any) => { server.removeListener("listening", onOk); reject(e); };
          const onOk = () => { server.removeListener("error", onErr); resolve(); };
          server.once("error", onErr);
          server.once("listening", onOk);
          server.listen(p, "127.0.0.1");
        });
        lastErr = null;
        break;
      } catch (e) { lastErr = e; }
    }
    if (lastErr) throw lastErr;
    this.server = server;
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : this.cfg.oauthCallbackPort;
    this.log.info("OAuth 回调服务器已启动 http://127.0.0.1:" + port + OAUTH_CALLBACK_PATH);
    return port;
  }

  /**
   * 生成授权 URL。
   *  mode=auto   本机启动 → 真的起 127.0.0.1:1455 回调端口，浏览器授权后自动收尾
   *  mode=manual 服务器部署 → 不起端口（起了也收不到你浏览器的回调），
   *              redirect_uri 仍然必须是 http://127.0.0.1:1455/auth/callback（OpenAI 白名单），
   *              你授权后浏览器会打不开这个地址，把地址栏那条 URL 复制回面板即可。
   */
  async begin(mode: "auto" | "manual" = "auto"): Promise<string> {
    if (mode === "manual") {
      const p = pkce();
      const state = base64url(crypto.randomBytes(24));
      const redirectUri = "http://127.0.0.1:" + this.cfg.oauthCallbackPort + OAUTH_CALLBACK_PATH;
      this.pending.set(state, { verifier: p.verifier, redirectUri, createdAt: Date.now() });
      this.pruneLonger();
      this.last = null;
      return buildAuthorizeUrl(this.cfg, p, state, redirectUri);
    }
    const port = await this.ensureServer();
    const redirectUri = "http://127.0.0.1:" + port + OAUTH_CALLBACK_PATH;
    const p = pkce();
    const state = base64url(crypto.randomBytes(24));
    this.pending.set(state, { verifier: p.verifier, redirectUri, createdAt: Date.now() });
    for (const [k, v] of this.pending) {
      if (Date.now() - v.createdAt > 10 * 60 * 1000) this.pending.delete(k);
    }
    this.last = null;
    return buildAuthorizeUrl(this.cfg, p, state, redirectUri);
  }

  status(): OAuthLoginResult | null {
    return this.last;
  }

  /** 待处理的登录数（面板用来提示"点过登录但还没回调"） */
  pendingCount(): number {
    this.prune();
    return this.pending.size;
  }

  /** 撤回所有待处理登录 + 清空上次结果 */
  cancel(): void {
    this.pending.clear();
    this.last = null;
  }

  private prune(): void {
    for (const [k, v] of this.pending) {
      if (Date.now() - v.createdAt > 10 * 60 * 1000) this.pending.delete(k);
    }
  }

  /** 手动模式给足 30 分钟（要走浏览器授权 + 复制粘贴，比自动流程慢） */
  private pruneLonger(): void {
    for (const [k, v] of this.pending) {
      if (Date.now() - v.createdAt > 30 * 60 * 1000) this.pending.delete(k);
    }
  }

  /** 最近一次成功的时间戳（面板用来判断"这个 code 是不是已经被自动回调吃掉了"） */
  lastSuccessAt(): number {
    return this.last?.ok ? this.last.at : 0;
  }

  /**
   * 手动完成登录（不依赖本地回调端口）：
   * 输入可以是完整回调 URL（http://127.0.0.1:1455/auth/callback?code=...&state=...），
   * 也可以是纯 code（此时要求只有一个待处理 state，或显式传入 state）。
   * 这条通道用于：回调端口被占 / 容器里没有浏览器 / 手机授权后把 URL 复制回来。
   */
  async completeManually(rawInput: string, explicitState = ""): Promise<OAuthLoginResult> {
    const input = String(rawInput ?? "").trim();
    if (!input) return { ok: false, message: "没有收到 code", at: Math.floor(Date.now() / 1000) };

    let code = "";
    let state = explicitState.trim();
    if (input.includes("code=")) {
      /* 允许直接粘整条回调 URL，也允许只粘 ?query 那段 */
      const qs = input.includes("?") ? input.slice(input.indexOf("?") + 1) : input;
      const params = new URLSearchParams(qs.split("#")[0]);
      code = params.get("code") ?? "";
      state = state || (params.get("state") ?? "");
      const err = params.get("error");
      if (err && !code) {
        this.last = { ok: false, message: "授权被拒绝: " + err, at: Math.floor(Date.now() / 1000) };
        return this.last;
      }
    } else {
      code = input;
    }
    if (!code) return { ok: false, message: "没能从输入里解析出 code", at: Math.floor(Date.now() / 1000) };

    this.prune();
    if (!state) {
      if (this.pending.size === 1) state = [...this.pending.keys()][0];
      else if (this.pending.size === 0) return { ok: false, message: "没有待处理的登录，请先点『生成授权链接』（state 可能已过期）", at: Math.floor(Date.now() / 1000) };
      else return { ok: false, message: "有多个待处理登录，请连同 state 一起粘贴完整回调 URL", at: Math.floor(Date.now() / 1000) };
    }
    const entry = this.pending.get(state);
    if (!entry) return { ok: false, message: "state 不匹配或已过期，请重新生成授权链接", at: Math.floor(Date.now() / 1000) };
    this.pending.delete(state);
    try {
      const result = await this.onCode(code, entry.verifier, entry.redirectUri);
      this.last = {
        ok: true,
        message: result.created ? "账号已添加 #" + result.accountId : "该账号已存在，已更新令牌 #" + result.accountId,
        accountId: result.accountId, created: result.created,
        at: Math.floor(Date.now() / 1000)
      };
      return this.last;
    } catch (e: any) {
      this.log.warn("OAuth 手动换 token 失败: " + e.message);
      this.last = { ok: false, message: friendlyOAuthError(e), at: Math.floor(Date.now() / 1000) };
      return this.last;
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== OAUTH_CALLBACK_PATH) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const error = url.searchParams.get("error") ?? "";
    const entry = this.pending.get(state);
    if (!entry) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      res.end(page("登录回调无效", "state 不匹配或已过期，请回到面板重新发起登录。"));
      return;
    }
    this.pending.delete(state);
    if (error || !code) {
      this.last = { ok: false, message: "授权被拒绝: " + (error || "missing code"), at: Math.floor(Date.now() / 1000) };
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      res.end(page("授权失败", String(error || "未收到 code")));
      return;
    }
    try {
      const result = await this.onCode(code, entry.verifier, entry.redirectUri);
      this.last = { ok: true, message: result.created ? "账号已添加" : "账号令牌已更新", accountId: result.accountId, created: result.created, at: Math.floor(Date.now() / 1000) };
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(page("登录完成", "可以关掉这个标签页，回到面板查看账号。"));
    } catch (e: any) {
      this.log.warn("OAuth 换 token 失败: " + e.message);
      this.last = { ok: false, message: friendlyOAuthError(e), at: Math.floor(Date.now() / 1000) };
      res.writeHead(500, { "content-type": "text/html; charset=utf-8" });
      res.end(page("登录失败", friendlyOAuthError(e)));
    }
  }
}

/** 回调页在 localhost 上，但 error 来自攻击者可构造的 query —— 一律转义，别给反射型 XSS 留门 */
function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function page(title: string, body: string): string {
  const t = escapeHtml(title);
  const b = escapeHtml(body);
  return "<!doctype html><meta charset=utf-8><title>" + t + "</title>" +
    "<body style=\"font-family:system-ui;padding:48px;max-width:640px;margin:0 auto\">" +
    "<h2>" + t + "</h2><p style=\"color:#555\">" + b + "</p></body>";
}

export function usageUrlForBase(base: string): string {
  try {
    const u = new URL(base);
    const path = u.pathname.replace(/\/codex\/?$/, "").replace(/\/$/, "");
    return u.origin + (path || "/backend-api") + "/wham/usage";
  } catch {
    return "https://chatgpt.com/backend-api/wham/usage";
  }
}

export function imageUrlForBase(base: string, kind: "generations" | "edits"): string {
  return base.replace(/\/$/, "") + "/images/" + kind;
}

export function responsesUrlForBase(base: string): string {
  return base.replace(/\/$/, "") + "/responses";
}

export function modelsUrlForBase(base: string, clientVersion: string): string {
  return base.replace(/\/$/, "") + "/models?client_version=" + encodeURIComponent(clientVersion);
}
