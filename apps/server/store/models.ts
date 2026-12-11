import { run } from "#server/store/db.ts";
import type { Db } from "#server/store/db.ts";

/**
 * 每账号一份模型快照（不同套餐可见的模型不一样，全局只存一份会互相覆盖）。
 * 全局那份（model_snapshot）保留给 /v1/models 的并集输出。
 */
export interface AccountModels {
  accountId: number;
  body: string;
  etag: string | null;
  fetchedAt: number;
}

export function saveAccountModels(db: Db, accountId: number, body: string, etag: string | null): void {
  run(db,
    `INSERT INTO account_models (account_id, body, etag, fetched_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET body = excluded.body, etag = excluded.etag, fetched_at = excluded.fetched_at`,
    accountId, body, etag, Math.floor(Date.now() / 1000));
}

export function loadAccountModels(db: Db, accountId: number): AccountModels | null {
  const row = db.raw.prepare("SELECT account_id AS accountId, body, etag, fetched_at AS fetchedAt FROM account_models WHERE account_id = ?")
    .get(accountId) as AccountModels | undefined;
  return row ?? null;
}

export function listAccountModels(db: Db): AccountModels[] {
  return db.raw.prepare("SELECT account_id AS accountId, body, etag, fetched_at AS fetchedAt FROM account_models")
    .all() as unknown as AccountModels[];
}

export function deleteAccountModels(db: Db, accountId: number): void {
  run(db, "DELETE FROM account_models WHERE account_id = ?", accountId);
}
