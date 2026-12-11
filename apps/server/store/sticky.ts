import { all, get, run, type Db } from "#server/store/db.ts";
import { nowSec } from "#server/utils.ts";

export interface Binding {
  sessionKey: string;
  accountId: number;
  kind: string;
  expiresAt: number;
  reason: string;
}

export function getBinding(db: Db, sessionKey: string): Binding | null {
  if (!sessionKey) return null;
  const r = get<any>(db, "SELECT session_key AS sessionKey, account_id AS accountId, kind, expires_at AS expiresAt, reason FROM sticky_bindings WHERE session_key = ?", sessionKey);
  if (!r) return null;
  if (r.expiresAt <= nowSec()) {
    run(db, "DELETE FROM sticky_bindings WHERE session_key = ?", sessionKey);
    return null;
  }
  return r as Binding;
}

export function bind(db: Db, sessionKey: string, accountId: number, kind: string, ttlSec: number, reason = ""): void {
  if (!sessionKey) return;
  const ts = nowSec();
  run(db,
    `INSERT INTO sticky_bindings (session_key, account_id, kind, created_at, touched_at, expires_at, reason)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(session_key) DO UPDATE SET account_id = excluded.account_id, touched_at = excluded.touched_at,
       expires_at = excluded.expires_at, reason = excluded.reason`,
    sessionKey, accountId, kind, ts, ts, ts + Math.max(60, ttlSec), reason);
}

export function touchBinding(db: Db, sessionKey: string, ttlSec: number): void {
  if (!sessionKey) return;
  run(db, "UPDATE sticky_bindings SET touched_at = ?, expires_at = ? WHERE session_key = ?", nowSec(), nowSec() + ttlSec, sessionKey);
}

export function unbind(db: Db, sessionKey: string, reason: string): void {
  if (!sessionKey) return;
  run(db, "DELETE FROM sticky_bindings WHERE session_key = ?", sessionKey);
  run(db, "INSERT INTO runtime_logs (ts, level, msg) VALUES (?, 'warn', ?)", nowSec(), "sticky_break " + sessionKey + " reason=" + reason);
}

export function countBindings(db: Db): number {
  const r = get<{ n: number }>(db, "SELECT COUNT(*) AS n FROM sticky_bindings");
  return r?.n ?? 0;
}

export function sweepBindings(db: Db): void {
  run(db, "DELETE FROM sticky_bindings WHERE expires_at <= ?", nowSec());
}

/** turn-state 溯源：记录本下游会话的 blob 由哪个账号铸造 */
export function noteTurnStateOrigin(db: Db, sessionKey: string, accountId: number, ttlSec: number): void {
  if (!sessionKey) return;
  run(db,
    "INSERT INTO turn_state_origins (session_key, account_id, expires_at) VALUES (?,?,?) " +
    "ON CONFLICT(session_key) DO UPDATE SET account_id = excluded.account_id, expires_at = excluded.expires_at",
    sessionKey, accountId, nowSec() + Math.max(60, ttlSec));
}

export function turnStateOriginAccount(db: Db, sessionKey: string): number | null {
  if (!sessionKey) return null;
  const r = get<any>(db, "SELECT account_id AS accountId, expires_at AS expiresAt FROM turn_state_origins WHERE session_key = ?", sessionKey);
  if (!r) return null;
  if (r.expiresAt <= nowSec()) {
    run(db, "DELETE FROM turn_state_origins WHERE session_key = ?", sessionKey);
    return null;
  }
  return r.accountId as number;
}

export function sweepTurnStateOrigins(db: Db): void {
  run(db, "DELETE FROM turn_state_origins WHERE expires_at <= ?", nowSec());
}

export function listBindings(db: Db, limit = 100): any[] {
  return all<any>(db,
    "SELECT session_key AS sessionKey, account_id AS accountId, kind, created_at AS createdAt, expires_at AS expiresAt, reason FROM sticky_bindings ORDER BY touched_at DESC LIMIT ?",
    limit);
}
