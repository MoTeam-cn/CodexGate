import path from "node:path";
import { all, get, run, type Db } from "#server/store/db.ts";
import { nowSec } from "#server/utils.ts";
import { sealNullable, openNullable } from "#server/crypto/vault.ts";
import type { Account, AccountStatus, AuthMode } from "#server/types.ts";

/**
 * 敏感字段落盘加密（AES-256-GCM，主密钥 data/master.key）。
 * AAD 绑定到"哪一行哪一列"（accounts:{id}:{column}）：密文在账号之间或字段之间
 * 搬家都解不开。兼容历史明文：没有 enc1: 前缀的值原样返回，老库在下次写入时自动变密文。
 */
export function accountDataDir(db: Db): string {
  return path.dirname(db.path);
}

export function accountAad(id: number, column: string): string {
  return "accounts:" + id + ":" + column;
}

interface Row {
  id: number; name: string; email: string | null; plan_type: string | null; account_id: string | null; user_id: string | null;
  auth_mode: string; access_token: string | null; refresh_token: string | null; id_token: string | null;
  api_key: string | null; status: string; weight: number; disabled_reason: string | null;
  cooldown_until: number; exhausted_until: number;
  primary_used: number | null; primary_window_min: number | null; primary_reset_at: number | null;
  secondary_used: number | null; secondary_window_min: number | null; secondary_reset_at: number | null;
  credits_balance: string | null; credits_unlimited: number | null;
  usage_checked_at: number | null; usage_raw: string | null; usage_error: string | null;
  fingerprint_seed: string | null; protocols: string | null;
  created_at: number; updated_at: number; last_refresh: number;
  last_error: string | null; last_error_at: number | null; inflight: number;
}

export function rowToAccount(r: Row, dataDir?: string): Account {
  const openA = (v: string | null, col: string) => (dataDir ? openNullable(dataDir, v, accountAad(r.id, col)) : v);
  return {
    id: r.id, name: r.name, email: r.email, planType: r.plan_type, accountId: r.account_id, userId: r.user_id,
    authMode: r.auth_mode as AuthMode,
    accessToken: openA(r.access_token, "access_token"), refreshToken: openA(r.refresh_token, "refresh_token"),
    idToken: openA(r.id_token, "id_token"), apiKey: openA(r.api_key, "api_key"),
    status: r.status as AccountStatus, weight: r.weight, disabledReason: r.disabled_reason,
    cooldownUntil: r.cooldown_until, exhaustedUntil: r.exhausted_until,
    primaryUsed: r.primary_used, primaryWindowMin: r.primary_window_min, primaryResetAt: r.primary_reset_at,
    secondaryUsed: r.secondary_used, secondaryWindowMin: r.secondary_window_min, secondaryResetAt: r.secondary_reset_at,
    creditsBalance: r.credits_balance, creditsUnlimited: r.credits_unlimited === null ? null : r.credits_unlimited === 1,
    usageCheckedAt: r.usage_checked_at, usageRaw: r.usage_raw, usageNorm: r.usage_norm ?? null, usageError: r.usage_error,
    fingerprintSeed: r.fingerprint_seed,
    protocols: r.protocols ? String(r.protocols).split(",").map((s) => s.trim()).filter(Boolean) : [],
    createdAt: r.created_at, updatedAt: r.updated_at, lastRefresh: r.last_refresh,
    lastError: r.last_error, lastErrorAt: r.last_error_at, inflight: r.inflight
  };
}

export function listAccounts(db: Db): Account[] {
  const dir = accountDataDir(db);
  return all<Row>(db, "SELECT * FROM accounts ORDER BY id ASC").map((r) => rowToAccount(r, dir));
}

export function getAccount(db: Db, id: number): Account | null {
  const r = get<Row>(db, "SELECT * FROM accounts WHERE id = ?", id);
  return r ? rowToAccount(r, accountDataDir(db)) : null;
}

export function findAccountByAccountId(db: Db, accountId: string): Account | null {
  const r = get<Row>(db, "SELECT * FROM accounts WHERE account_id = ? ORDER BY id ASC LIMIT 1", accountId);
  return r ? rowToAccount(r, accountDataDir(db)) : null;
}

export function findAccountByUserId(db: Db, userId: string): Account | null {
  const r = get<Row>(db, "SELECT * FROM accounts WHERE user_id = ? ORDER BY id ASC LIMIT 1", userId);
  return r ? rowToAccount(r, accountDataDir(db)) : null;
}

/**
 * 判断这次 OAuth 登录是不是同一个人（决定"更新"还是"新建"）。
 *
 * 关键点：同一个 ChatGPT 工作区里多个账号的 `chatgpt_account_id` 是一样的，
 * 只按 account_id 查重会把"第二个账号"误判成"已有账号"—— 登录成功但列表不涨。
 * 所以优先用 user_id（每人唯一），没有再退回 email，最后才是 account_id。
 */
export function findSameOauthAccount(
  db: Db,
  info: { accountId?: string | null; userId?: string | null; email?: string | null }
): Account | null {
  if (info.userId) {
    /* 有 user_id 就只认它：account_id 是"工作区"级别，同工作区多账号会重名 */
    return findAccountByUserId(db, info.userId);
  }
  if (info.email) {
    const r = get<Row>(db, "SELECT * FROM accounts WHERE email = ? ORDER BY id ASC LIMIT 1", info.email);
    if (r) return rowToAccount(r, accountDataDir(db));
  }
  if (info.accountId) return findAccountByAccountId(db, info.accountId);
  return null;
}

export interface NewAccount {
  name: string;
  email?: string | null;
  planType?: string | null;
  accountId?: string | null;
  userId?: string | null;
  authMode: AuthMode;
  accessToken?: string | null;
  refreshToken?: string | null;
  idToken?: string | null;
  apiKey?: string | null;
  fingerprintSeed?: string | null;
  protocols?: string[];
}

export function createAccount(db: Db, a: NewAccount): Account {
  const ts = nowSec();
  const dir = accountDataDir(db);
  /* AAD 要带行 id，所以先插入、拿到 id 后再把密文补进去（同一事务里，外部看不到半成品） */
  db.raw.exec("BEGIN");
  try {
    run(db,
      `INSERT INTO accounts (name, email, plan_type, account_id, user_id, auth_mode, status, weight, fingerprint_seed, protocols, created_at, updated_at, last_refresh)
       VALUES (?,?,?,?,?,?, 'active', 1, ?, ?, ?, ?, ?)`,
      a.name, a.email ?? null, a.planType ?? null, a.accountId ?? null, a.userId ?? null, a.authMode,
      a.fingerprintSeed ?? null, (a.protocols ?? []).join(","), ts, ts, ts);
    const idRow = get<{ id: number }>(db, "SELECT last_insert_rowid() AS id")!;
    const id = Number(idRow.id);
    const seal = (v: string | null | undefined, col: string) => sealNullable(dir, v, accountAad(id, col));
    run(db, "UPDATE accounts SET access_token = ?, refresh_token = ?, id_token = ?, api_key = ? WHERE id = ?",
      seal(a.accessToken, "access_token"), seal(a.refreshToken, "refresh_token"), seal(a.idToken, "id_token"), seal(a.apiKey, "api_key"), id);
    db.raw.exec("COMMIT");
    const row = get<Row>(db, "SELECT * FROM accounts WHERE id = ?", id)!;
    return rowToAccount(row, dir);
  } catch (e) {
    try { db.raw.exec("ROLLBACK"); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * 写入新令牌。刷新成功同时清掉错误状态：
 *   - last_error / last_error_at 归零
 *   - 之前被标成 error（refresh_token 已失效）的账号恢复 active、清掉 disabled_reason
 * 这样"刷新成功后重置错误状态"不依赖调用方逐个记得做。
 */
export function updateAccountTokens(db: Db, id: number, t: { accessToken?: string; refreshToken?: string; idToken?: string }): void {
  const ts = nowSec();
  const dir = accountDataDir(db);
  const seal = (v: string, col: string) => sealNullable(dir, v, accountAad(id, col));
  const sets: string[] = ["updated_at = ?", "last_refresh = ?", "last_error = NULL", "last_error_at = NULL"];
  const args: any[] = [ts, ts];
  if (t.accessToken !== undefined) { sets.push("access_token = ?", "usage_error = NULL"); args.push(seal(t.accessToken, "access_token")); }
  if (t.refreshToken !== undefined) { sets.push("refresh_token = ?"); args.push(seal(t.refreshToken, "refresh_token")); }
  if (t.idToken !== undefined) { sets.push("id_token = ?"); args.push(seal(t.idToken, "id_token")); }
  /* 只把 error 状态拉回 active（exhausted / disabled 是别的语义，不动） */
  sets.push("status = CASE WHEN status = 'error' THEN 'active' ELSE status END");
  sets.push("disabled_reason = CASE WHEN status = 'error' THEN NULL ELSE disabled_reason END");
  args.push(id);
  run(db, `UPDATE accounts SET ${sets.join(", ")} WHERE id = ?`, ...args);
}

/**
 * 刷新租约（跨实例防并发刷新）：accounts.inflight 存"租约到期时间（秒）"，0 = 空闲。
 * 用一条带条件的 UPDATE 抢占：只有 inflight=0 或已过期的行才能被改成自己的到期时间。
 * 返回 true = 抢到了；false = 另一个进程/实例正在刷新这个账号。
 */
export function claimRefreshLease(db: Db, id: number, leaseSec = 60): boolean {
  const now = nowSec();
  const r = db.raw.prepare(
    "UPDATE accounts SET inflight = ? WHERE id = ? AND (inflight IS NULL OR inflight = 0 OR inflight <= ?)"
  ).run(now + leaseSec, id, now) as any;
  return Number(r?.changes ?? 0) > 0;
}

export function releaseRefreshLease(db: Db, id: number): void {
  try {
    db.raw.prepare("UPDATE accounts SET inflight = 0 WHERE id = ?").run(id);
  } catch { /* 释放失败不影响结果：租约到期自动失效 */ }
}

export function setAccountStatus(db: Db, id: number, status: AccountStatus, reason?: string | null): void {
  run(db, "UPDATE accounts SET status = ?, disabled_reason = ?, updated_at = ? WHERE id = ?", status, reason ?? null, nowSec(), id);
}

export function cooldownAccount(db: Db, id: number, untilSec: number, reason: string): void {
  run(db, "UPDATE accounts SET cooldown_until = ?, last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ?",
    untilSec, reason, nowSec(), nowSec(), id);
}

export function sealAccount(db: Db, id: number, untilSec: number, reason: string): void {
  run(db, "UPDATE accounts SET status = 'exhausted', exhausted_until = ?, disabled_reason = ?, last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ?",
    untilSec, reason, reason, nowSec(), nowSec(), id);
}

export function reviveAccount(db: Db, id: number): void {
  run(db, "UPDATE accounts SET status = 'active', exhausted_until = 0, cooldown_until = 0, disabled_reason = NULL, updated_at = ? WHERE id = ?", nowSec(), id);
}

/** 账号级协议白名单（空 = 全开） */
export function setAccountProtocols(db: Db, id: number, protocols: string[]): void {
  run(db, "UPDATE accounts SET protocols = ?, updated_at = ? WHERE id = ?", (protocols ?? []).join(","), nowSec(), id);
}

export function setWeight(db: Db, id: number, weight: number): void {
  run(db, "UPDATE accounts SET weight = ?, updated_at = ? WHERE id = ?", Math.max(1, Math.min(100, Math.floor(weight))), nowSec(), id);
}

export function setFingerprintSeed(db: Db, id: number, seed: string): void {
  run(db, "UPDATE accounts SET fingerprint_seed = ?, updated_at = ? WHERE id = ?", seed, nowSec(), id);
}

export function recordError(db: Db, id: number, message: string): void {
  run(db, "UPDATE accounts SET last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ?", message.slice(0, 500), nowSec(), nowSec(), id);
}

export interface UsageSnapshot {
  primaryUsed?: number | null; primaryWindowMin?: number | null; primaryResetAt?: number | null;
  secondaryUsed?: number | null; secondaryWindowMin?: number | null; secondaryResetAt?: number | null;
  creditsBalance?: string | null; creditsUnlimited?: boolean | null;
  raw?: string | null; error?: string | null;
}

export function saveUsage(db: Db, id: number, s: UsageSnapshot): void {
  const ts = nowSec();
  const cur = getAccount(db, id);
  if (!cur) return;
  run(db,
    `UPDATE accounts SET primary_used = ?, primary_window_min = ?, primary_reset_at = ?,
       secondary_used = ?, secondary_window_min = ?, secondary_reset_at = ?,
       credits_balance = ?, credits_unlimited = ?, usage_checked_at = ?, usage_raw = ?, usage_norm = ?, usage_error = ?, updated_at = ?
     WHERE id = ?`,
    s.primaryUsed !== undefined ? s.primaryUsed : cur.primaryUsed,
    s.primaryWindowMin !== undefined ? s.primaryWindowMin : cur.primaryWindowMin,
    s.primaryResetAt !== undefined ? s.primaryResetAt : cur.primaryResetAt,
    s.secondaryUsed !== undefined ? s.secondaryUsed : cur.secondaryUsed,
    s.secondaryWindowMin !== undefined ? s.secondaryWindowMin : cur.secondaryWindowMin,
    s.secondaryResetAt !== undefined ? s.secondaryResetAt : cur.secondaryResetAt,
    s.creditsBalance !== undefined ? s.creditsBalance : cur.creditsBalance,
    s.creditsUnlimited === undefined || s.creditsUnlimited === null ? (cur.creditsUnlimited === null ? null : (cur.creditsUnlimited ? 1 : 0)) : (s.creditsUnlimited ? 1 : 0),
    ts,
    s.raw !== undefined ? s.raw : cur.usageRaw,
    s.usageNorm !== undefined ? s.usageNorm : cur.usageNorm,
    s.error !== undefined ? s.error : cur.usageError,
    ts, id);
}

export function deleteAccount(db: Db, id: number): void {
  run(db, "DELETE FROM accounts WHERE id = ?", id);
  run(db, "DELETE FROM sticky_bindings WHERE account_id = ?", id);
  run(db, "DELETE FROM account_models WHERE account_id = ?", id);
}

/** 健康判定：active、不在冷却、不在封印期 */
export function isHealthy(a: Account, now = nowSec()): boolean {
  if (a.status !== "active") {
    if (a.status === "exhausted" && a.exhaustedUntil > 0 && a.exhaustedUntil <= now) return true;
    return false;
  }
  if (a.cooldownUntil > now) return false;
  return true;
}
