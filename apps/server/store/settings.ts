import { get, run, type Db } from "#server/store/db.ts";

export function getSetting(db: Db, k: string): string | null {
  const r = get<{ v: string }>(db, "SELECT v FROM settings WHERE k = ?", k);
  return r?.v ?? null;
}

export function setSetting(db: Db, k: string, v: string): void {
  run(db, "INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
}

export function deleteSetting(db: Db, k: string): void {
  run(db, "DELETE FROM settings WHERE k = ?", k);
}

export function allSettings(db: Db): Record<string, string> {
  const rows = db.raw.prepare("SELECT k, v FROM settings").all() as Array<{ k: string; v: string }>;
  const out: Record<string, string> = {};
  for (const r of rows) out[r.k] = r.v;
  return out;
}

export interface ModelSnapshot {
  body: string;
  etag: string | null;
  fetchedAt: number;
  accountId: number | null;
}

export function saveModelSnapshot(db: Db, s: ModelSnapshot): void {
  run(db,
    "INSERT INTO model_snapshot (id, body, etag, fetched_at, account_id) VALUES (1, ?, ?, ?, ?) " +
    "ON CONFLICT(id) DO UPDATE SET body = excluded.body, etag = excluded.etag, fetched_at = excluded.fetched_at, account_id = excluded.account_id",
    s.body, s.etag, s.fetchedAt, s.accountId);
}

export function loadModelSnapshot(db: Db): ModelSnapshot | null {
  const r = get<any>(db, "SELECT body, etag, fetched_at AS fetchedAt, account_id AS accountId FROM model_snapshot WHERE id = 1");
  return r ? (r as ModelSnapshot) : null;
}
