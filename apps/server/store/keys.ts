import { all, get, run, type Db } from "./db.ts";
import { nowSec, randomToken, sha256 } from "../utils.ts";
import type { ApiKey, ReasoningConflict } from "../types.ts";

interface Row {
  id: number; name: string; prefix: string; hash: string; enabled: number;
  use_codex_fingerprint: number; reasoning_conflict: string | null; model_allow: string;
  rpm: number; daily_tokens: number; passthrough_key: string | null;
  created_at: number; last_used_at: number | null;
}

export function rowToKey(r: Row): ApiKey {
  return {
    id: r.id, name: r.name, prefix: r.prefix, hash: r.hash, enabled: r.enabled === 1,
    useCodexFingerprint: r.use_codex_fingerprint === 1,
    reasoningConflict: (r.reasoning_conflict as ReasoningConflict | null) ?? null,
    modelAllow: r.model_allow ? r.model_allow.split(",").map((s) => s.trim()).filter(Boolean) : [],
    rpm: r.rpm, dailyTokens: r.daily_tokens, passthroughKey: r.passthrough_key,
    createdAt: r.created_at, lastUsedAt: r.last_used_at
  };
}

export function listKeys(db: Db): ApiKey[] {
  return all<Row>(db, "SELECT * FROM api_keys ORDER BY id ASC").map(rowToKey);
}

export function createKey(db: Db, input: {
  name: string; useCodexFingerprint?: boolean; reasoningConflict?: ReasoningConflict | null;
  modelAllow?: string[]; rpm?: number; dailyTokens?: number; passthroughKey?: string | null;
}): { key: ApiKey; plaintext: string } {
  const plaintext = "sk-cgw-" + randomToken(24);
  run(db,
    `INSERT INTO api_keys (name, prefix, hash, enabled, use_codex_fingerprint, reasoning_conflict, model_allow, rpm, daily_tokens, passthrough_key, created_at)
     VALUES (?,?,?,1,?,?,?,?,?,?,?)`,
    input.name, plaintext.slice(0, 12), sha256(plaintext),
    input.useCodexFingerprint === false ? 0 : 1,
    input.reasoningConflict ?? null,
    (input.modelAllow ?? []).join(","),
    Math.max(0, input.rpm ?? 0), Math.max(0, input.dailyTokens ?? 0),
    input.passthroughKey ?? null, nowSec());
  const row = get<Row>(db, "SELECT * FROM api_keys ORDER BY id DESC LIMIT 1")!;
  return { key: rowToKey(row), plaintext };
}

export function findKeyByPlaintext(db: Db, plaintext: string): ApiKey | null {
  const r = get<Row>(db, "SELECT * FROM api_keys WHERE hash = ?", sha256(plaintext));
  return r ? rowToKey(r) : null;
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
