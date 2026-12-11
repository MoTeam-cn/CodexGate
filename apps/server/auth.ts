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

export function authenticate(db: Db, cfg: Config, req: IncomingMessage): AuthOutcome {
  const token = bearerOf(req);
  if (!token) return { state: null, reason: "missing_credentials" };

  if (token.startsWith("sk-cgw-")) {
    const key = findKeyByPlaintext(db, token);
    if (!key) return { state: null, reason: "invalid_api_key" };
    if (!key.enabled) return { state: null, reason: "api_key_disabled" };
    touchKey(db, key.id);
    return { state: { kind: "key", apiKey: key, raw: token }, reason: "ok" };
  }
  if (checkAdminToken(db, cfg, token)) {
    return { state: { kind: "admin", apiKey: null, raw: token }, reason: "ok" };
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
