import path from "node:path";
import { all, get, run, type Db } from "#server/store/db.ts";
import { nowSec, randomToken, sha256 } from "#server/utils.ts";
import { sealNullable, openNullable } from "#server/crypto/vault.ts";
import type { ApiKey, ReasoningConflict } from "#server/types.ts";

/** 透传用的上游 Key 也加密落盘（AAD 绑定 api_keys:passthrough_key） */
function keyDataDir(db: Db): string {
  return path.dirname(db.path);
}

interface Row {
  id: number; name: string; prefix: string; hash: string; enabled: number;
  use_codex_fingerprint: number; reasoning_conflict: string | null; model_allow: string;
  rpm: number; daily_tokens: number; passthrough_key: string | null;
  protocols: string; created_at: number; last_used_at: number | null;
}

/** "responses,chat" → ["responses","chat"]；空串 = 不限制 */
export function splitProtocols(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return String(raw).split(",").map((s) => s.trim()).filter(Boolean);
}

export function joinProtocols(list: string[] | undefined): string {
  return (list ?? []).map((s) => String(s).trim()).filter(Boolean).join(",");
}

export function rowToKey(r: Row, dataDir?: string): ApiKey {
  return {
    id: r.id, name: r.name, prefix: r.prefix, hash: r.hash, enabled: r.enabled === 1,
    useCodexFingerprint: r.use_codex_fingerprint === 1,
    reasoningConflict: (r.reasoning_conflict as ReasoningConflict | null) ?? null,
    modelAllow: r.model_allow ? r.model_allow.split(",").map((s) => s.trim()).filter(Boolean) : [],
    protocols: splitProtocols(r.protocols),
    rpm: r.rpm, dailyTokens: r.daily_tokens,
    passthroughKey: dataDir ? openNullable(dataDir, r.passthrough_key, "api_keys:passthrough_key") : r.passthrough_key,
    createdAt: r.created_at, lastUsedAt: r.last_used_at
  };
}

export function listKeys(db: Db): ApiKey[] {
  const dir = keyDataDir(db);
  return all<Row>(db, "SELECT * FROM api_keys ORDER BY id ASC").map((r) => rowToKey(r, dir));
}

export function createKey(db: Db, input: {
  name: string; useCodexFingerprint?: boolean; reasoningConflict?: ReasoningConflict | null;
  modelAllow?: string[]; protocols?: string[]; rpm?: number; dailyTokens?: number; passthroughKey?: string | null;
}): { key: ApiKey; plaintext: string } {
  const plaintext = "sk-cgw-" + randomToken(24);
  run(db,
    `INSERT INTO api_keys (name, prefix, hash, enabled, use_codex_fingerprint, reasoning_conflict, model_allow, rpm, daily_tokens, passthrough_key, protocols, created_at)
     VALUES (?,?,?,1,?,?,?,?,?,?,?,?)`,
    input.name, plaintext.slice(0, 12), sha256(plaintext),
    input.useCodexFingerprint === false ? 0 : 1,
    input.reasoningConflict ?? null,
    (input.modelAllow ?? []).join(","),
    Math.max(0, input.rpm ?? 0), Math.max(0, input.dailyTokens ?? 0),
    sealNullable(keyDataDir(db), input.passthroughKey ?? null, "api_keys:passthrough_key"), joinProtocols(input.protocols), nowSec());
  const row = get<Row>(db, "SELECT * FROM api_keys ORDER BY id DESC LIMIT 1")!;
  return { key: rowToKey(row, keyDataDir(db)), plaintext };
}

export function findKeyByPlaintext(db: Db, plaintext: string): ApiKey | null {
  const r = get<Row>(db, "SELECT * FROM api_keys WHERE hash = ?", sha256(plaintext));
  return r ? rowToKey(r, keyDataDir(db)) : null;
}

/** 改协议白名单（空数组 = 全开） */
export function setKeyProtocols(db: Db, id: number, protocols: string[]): void {
  run(db, "UPDATE api_keys SET protocols = ? WHERE id = ?", joinProtocols(protocols), id);
}

export function touchKey(db: Db, id: number): void {
  run(db, "UPDATE api_keys SET last_used_at = ? WHERE id = ?", nowSec(), id);
}

export function deleteKey(db: Db, id: number): void {
  run(db, "DELETE FROM api_keys WHERE id = ?", id);
  run(db, "DELETE FROM api_key_usage WHERE key_id = ?", id);
}

export function setKeyEnabled(db: Db, id: number, enabled: boolean): void {
  run(db, "UPDATE api_keys SET enabled = ? WHERE id = ?", enabled ? 1 : 0, id);
}

export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function usageToday(db: Db, keyId: number): { requests: number; tokens: number } {
  const r = get<{ requests: number; tokens: number }>(
    db, "SELECT requests, total_tokens AS tokens FROM api_key_usage WHERE key_id = ? AND day = ?", keyId, today());
  return r ?? { requests: 0, tokens: 0 };
}
