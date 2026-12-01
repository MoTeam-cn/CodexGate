import crypto from "node:crypto";

export function num(v: unknown, def: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

export function bool(v: unknown, def = false): boolean {
  if (v === undefined || v === null || v === "") return def;
  const s = String(v).trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "on";
}

export function stripSlash(s: string): string {
  return String(s || "").replace(/\/+$/, "");
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export function nowMs(): number {
  return Date.now();
}

/** 从任意种子确定性派生 32 位 hex（session-id / thread-id / 指纹 ID 都用它） */
export function deriveHex(seed: string, len = 32): string {
  let out = "";
  let counter = 0;
  while (out.length < len) {
    out += crypto.createHash("sha256").update(seed + ":" + counter).digest("hex");
    counter++;
  }
  return out.slice(0, len);
}

export function sha256(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}

export function randomToken(bytes = 24): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function uuidv4(): string {
  return crypto.randomUUID();
}

export function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function headerValue(v: string | string[] | undefined): string {
  if (Array.isArray(v)) return v[0] ?? "";
  return v ?? "";
}

export function lowerHeaders(h: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || v === null) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? String(v[0]) : String(v);
  }
  return out;
}

/** rawHeaders（[name, value, name, value…]）转有序对，保留大小写与顺序 */
export function rawHeaderPairs(raw: string[]): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  for (let i = 0; i + 1 < raw.length; i += 2) out.push({ name: raw[i]!, value: raw[i + 1]! });
  return out;
}

/** 粗粒度 token 估算：CJK 一字符一 token，其余按 4 字符一 token */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c >= 0x2e80) cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 4);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function truncate(s: string, n = 300): string {
  if (!s) return "";
  return s.length <= n ? s : s.slice(0, n) + "…";
}

/** 宽松 JSON 路径取值（client_metadata.x-codex-window-id 这种点号路径） */
export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function decodeJwtPayload(jwt: string): Record<string, any> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    const buf = Buffer.from(parts[1]!.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    return JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
}

export function jwtExp(jwt: string): number | null {
  const p = decodeJwtPayload(jwt);
  const exp = p?.exp;
  return typeof exp === "number" ? exp : null;
}

export function isPlainObject(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
