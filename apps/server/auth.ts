import { findKeyByPlaintext, touchKey } from "#server/store/keys.ts";
import { checkAdminToken } from "#server/tokens.ts";
import type { Db } from "#server/store/db.ts";
import type { ApiKey, AuthState, Config } from "#server/types.ts";
import type { IncomingMessage } from "node:http";

export interface AuthOutcome {
  state: AuthState | null;
  reason: string;
}

function bearerOf(req: IncomingMessage): string {
  const h = req.headers["authorization"];
  const raw = Array.isArray(h) ? h[0] : h;
  if (raw && /^Bearer\s+/i.test(raw)) return raw.replace(/^Bearer\s+/i, "").trim();
  const xk = req.headers["x-api-key"];
  const xkv = Array.isArray(xk) ? xk[0] : xk;
  return (xkv ?? "").trim();
}

/**
 * /v1 鉴权：只认 sk-cgw-* 网关 Key。
 * 面板管理令牌（ADMIN_TOKEN / admin.json）不再能当 API Key 用 —— 之前它能调 /v1
 * 并让 /v1/usage 返回全局用量，泄漏即等于拿到管理权限（M3）。
 */
export function authenticate(db: Db, _cfg: Config, req: IncomingMessage): AuthOutcome {
  const token = bearerOf(req);
  if (!token) return { state: null, reason: "missing_credentials" };

  if (token.startsWith("sk-cgw-")) {
    const key = findKeyByPlaintext(db, token);
    if (!key) return { state: null, reason: "invalid_api_key" };
    if (!key.enabled) return { state: null, reason: "api_key_disabled" };
    touchKey(db, key.id);
    return { state: { kind: "key", apiKey: key, raw: token }, reason: "ok" };
  }
  return { state: null, reason: "invalid_api_key" };
}

export function adminAuthorized(db: Db, cfg: Config, req: IncomingMessage): boolean {
  const h = req.headers["x-admin-token"];
  const token = (Array.isArray(h) ? h[0] : h) ?? bearerOf(req);
  return !!token && checkAdminToken(db, cfg, token);
}

export function apiKeyOf(state: AuthState | null): ApiKey | null {
  return state?.apiKey ?? null;
}
