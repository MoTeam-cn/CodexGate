import { H, HOP_BY_HOP, AUTH_HEADER_NAMES, DEFAULT_ORIGINATOR } from "#server/constants.ts";
import { deriveHex, lowerHeaders } from "#server/utils.ts";
import type { Account, ApiKey, Config } from "#server/types.ts";

export interface HeaderPair { name: string; value: string }

export function findHeader(pairs: HeaderPair[], name: string): number {
  const lk = name.toLowerCase();
  return pairs.findIndex((p) => p.name.toLowerCase() === lk);
}

export function getHeader(pairs: HeaderPair[], name: string): string {
  const i = findHeader(pairs, name);
  return i >= 0 ? pairs[i]!.value : "";
}

export function setHeader(pairs: HeaderPair[], name: string, value: string): void {
  const i = findHeader(pairs, name);
  if (i >= 0) pairs[i] = { name: pairs[i]!.name, value };
  else pairs.push({ name, value });
}

export function delHeader(pairs: HeaderPair[], name: string): void {
  const lk = name.toLowerCase();
  for (let i = pairs.length - 1; i >= 0; i--) if (pairs[i]!.name.toLowerCase() === lk) pairs.splice(i, 1);
}

export function pairsToRecord(pairs: HeaderPair[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs) out[p.name] = p.value;
  return out;
}

const UA_RE = /^(codex_cli_rs|codex-tui|codex_vscode|Codex)[\/ ]/i;
const ORIGINATOR_OK = /^(codex_cli_rs|codex-tui|codex_vscode|codex_atlas|codex_chatgpt_desktop|Codex .+)$/;

/** 只读元数据端点不守卫（缺头就自己补全成 Codex 的样子） */
const GUARD_EXEMPT: RegExp[] = [/^\/v1\/models(\/|$)/, /^\/v1\/usage$/];

export function isGuardExempt(method: string, url: string): boolean {
  const m = method.toUpperCase();
  if (m !== "GET" && m !== "HEAD") return false;
  const p = url.split("?")[0] ?? "";
  return GUARD_EXEMPT.some((re) => re.test(p));
}

export function buildUserAgent(cfg: Config): string {
  return cfg.fingerprintOriginator + "/" + cfg.fingerprintUaVersion + " (" + cfg.fingerprintOs + "; " + cfg.fingerprintArch + ") " + cfg.fingerprintTerm;
}

export function checkIdentity(pairs: HeaderPair[], cfg: Config): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  const lh = lowerHeaders(pairsToRecord(pairs));
  for (const name of cfg.guardRequire) {
    const v = String(lh[name] ?? "").trim();
    if (!v) { missing.push(name); continue; }
    if (name === "user-agent" && !UA_RE.test(v)) missing.push("user-agent(codex_cli_rs/*)");
    if (name === "originator" && !ORIGINATOR_OK.test(v)) missing.push("originator(codex_cli_rs)");
  }
  return { ok: missing.length === 0, missing };
}

/** 身份层注入：UA / originator 缺失或形状不对时补成规范值 */
export function injectIdentity(pairs: HeaderPair[], cfg: Config): void {
  const ua = getHeader(pairs, H.userAgent);
  if (!ua || !UA_RE.test(ua)) setHeader(pairs, H.userAgent, buildUserAgent(cfg));
  const orig = getHeader(pairs, H.originator);
  if (!orig || !ORIGINATOR_OK.test(orig)) setHeader(pairs, H.originator, cfg.fingerprintOriginator);
}

/**
 * 协议层注入：会话标识、accept、x-codex-exclude。
 * union 模式同时补齐新老两套命名（session-id/thread-id 与 session_id/conversation_id），同值。
 */
export function injectProtocol(pairs: HeaderPair[], cfg: Config, seed: string, sessionIdRaw: string, threadIdRaw: string): { sessionId: string; threadId: string } {
  const sessionId = sessionIdRaw || deriveHex("sid:" + seed, 32);
  const threadId = threadIdRaw || deriveHex("tid:" + seed + ":" + sessionId, 32);

  if (cfg.headerMode !== "off") {
    if (!getHeader(pairs, H.sessionId)) setHeader(pairs, H.sessionId, sessionId);
    if (!getHeader(pairs, H.threadId)) setHeader(pairs, H.threadId, threadId);
    if (cfg.headerMode === "union") {
      if (!getHeader(pairs, H.sessionIdLegacy)) setHeader(pairs, H.sessionIdLegacy, sessionId);
      if (!getHeader(pairs, H.conversationId)) setHeader(pairs, H.conversationId, threadId);
    }
    if (!getHeader(pairs, H.clientRequestId)) setHeader(pairs, H.clientRequestId, threadId);
    if (!getHeader(pairs, H.codexExclude)) setHeader(pairs, H.codexExclude, "tools,usage.attribution");
    setHeader(pairs, "accept", "text/event-stream");
  }
  return { sessionId, threadId };
}

/** 从客户端头里取会话标识（新老命名都认） */
export function clientSessionId(pairs: HeaderPair[]): string {
  return getHeader(pairs, H.threadId) || getHeader(pairs, H.sessionId) || getHeader(pairs, H.conversationId) || getHeader(pairs, H.sessionIdLegacy);
}

/** 客户端身份头剥离：把客户端自己的凭据头换成账号的（在 upstream/headers.ts 里调用） */
export function stripCredentialHeaders(pairs: HeaderPair[]): HeaderPair[] {
  return pairs.filter((p) => {
    const lk = p.name.toLowerCase();
    if (AUTH_HEADER_NAMES.has(lk)) return false;
    if (HOP_BY_HOP.has(lk)) return false;
    return true;
  });
}

export interface FingerprintIds {
  installationId: string;
  sessionId: string;
  threadId: string;
}

/**
 * 设备/会话指纹收敛（CODEX_FINGERPRINT_MODE）。
 * 多人共用一个号时，上游会按 installation/session/thread 数设备与会话。
 */
export function fingerprintIds(account: Account, cfg: Config, clientSession: string): FingerprintIds | null {
  if (cfg.fingerprintMode === "off") return null;
  const seed = account.fingerprintSeed || "acct:" + account.id;
  const installationId = deriveHex("install:" + seed, 32);
  if (cfg.fingerprintMode === "device") {
    return { installationId, sessionId: "", threadId: "" };
  }
  const sessionId = deriveHex("session:" + seed, 32);
  const threadId = cfg.fingerprintMode === "full" ? deriveHex("thread:" + seed, 32) : deriveHex("thread:" + seed + ":" + (clientSession || "default"), 32);
  return { installationId, sessionId, threadId };
}

export function applyFingerprintHeaders(pairs: HeaderPair[], ids: FingerprintIds | null, cfg: Config): void {
  if (!ids) return;
  setHeader(pairs, H.codexInstallationId, ids.installationId);
  if (ids.sessionId) {
    setHeader(pairs, H.sessionId, ids.sessionId);
    if (cfg.headerMode === "union") setHeader(pairs, H.sessionIdLegacy, ids.sessionId);
  }
  if (ids.threadId) {
    setHeader(pairs, H.threadId, ids.threadId);
    setHeader(pairs, H.clientRequestId, ids.threadId);
    if (cfg.headerMode === "union") setHeader(pairs, H.conversationId, ids.threadId);
  }
}

/** 收敛写入 body.client_metadata 的同一份 ID（body 与 header 必须一致，否则比不收敛更可疑） */
export function applyFingerprintMetadata(body: Record<string, any>, ids: FingerprintIds | null): void {
  if (!ids || !body || typeof body !== "object") return;
  const md = body.client_metadata;
  if (!md || typeof md !== "object") return;
  md["x-codex-installation-id"] = ids.installationId;
  if (ids.sessionId) md["x-codex-session-id"] = ids.sessionId;
  if (ids.threadId) md["x-codex-thread-id"] = ids.threadId;
}

/** 按 Key 决定是否强制注入身份头（第三方客户端也要看起来像 Codex） */
export function shouldEnforceIdentity(key: ApiKey | null): boolean {
  return key ? key.useCodexFingerprint : true;
}

export const DEFAULT_ORIGINATOR_EXPORT = DEFAULT_ORIGINATOR;
