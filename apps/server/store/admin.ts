import crypto from "node:crypto";
import type { Db } from "#server/store/db.ts";

/**
 * 面板管理员凭据。
 *
 * 口令只存 scrypt 哈希（盐随机），**不可逆** —— 忘了就只能重置：
 *   node server/cli.ts reset-key       （只清口令，下次访问重新初始化）
 *   node server/cli.ts set-key <新口令> （命令行直接设新口令）
 * 初始化完成后浏览器拿到的持久票据也存在这里（只存 sha256）。
 */
const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32 };

export interface AdminRow {
  salt: string;
  hash: string;
  updated_at: number;
}

function ensure(db: Db): void {
  db.raw.exec(`
    CREATE TABLE IF NOT EXISTS panel_admin (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      salt TEXT NOT NULL,
      hash TEXT NOT NULL,
      algo TEXT NOT NULL DEFAULT 'scrypt-2^15',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS panel_tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT NOT NULL UNIQUE,
      label TEXT,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL DEFAULT 0
    );
  `);
}

function scrypt(password: string, salt: string): Buffer {
  return crypto.scryptSync(password.normalize("NFKC"), Buffer.from(salt, "base64"), SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 128 * SCRYPT.N * SCRYPT.r * 2
  });
}

export function isInitialized(db: Db): boolean {
  ensure(db);
  const row = db.raw.prepare("SELECT COUNT(*) AS n FROM panel_admin").get() as any;
  return Number(row?.n ?? 0) > 0;
}

export function setAdminPassword(db: Db, password: string): void {
  ensure(db);
  const salt = crypto.randomBytes(16).toString("base64");
  const hash = scrypt(password, salt).toString("base64");
  db.raw
    .prepare("INSERT INTO panel_admin (id, salt, hash, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET salt = excluded.salt, hash = excluded.hash, updated_at = excluded.updated_at")
    .run(salt, hash, Math.floor(Date.now() / 1000));
  revokeAllTickets(db);
}

export function verifyAdminPassword(db: Db, password: string): boolean {
  ensure(db);
  const row = db.raw.prepare("SELECT salt, hash FROM panel_admin WHERE id = 1").get() as AdminRow | undefined;
  if (!row) return false;
  const expected = Buffer.from(row.hash, "base64");
  const actual = scrypt(password, row.salt);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function resetAdmin(db: Db): void {
  ensure(db);
  db.raw.prepare("DELETE FROM panel_admin WHERE id = 1").run();
  revokeAllTickets(db);
}

function hashTicket(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

/** 登录成功后签发持久票据（浏览器 localStorage），服务端只留哈希 */
export function issueTicket(db: Db, label = "panel"): string {
  ensure(db);
  const raw = crypto.randomBytes(32).toString("base64url");
  db.raw
    .prepare("INSERT INTO panel_tickets (hash, label, created_at, last_used_at) VALUES (?, ?, ?, ?)")
    .run(hashTicket(raw), label, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000));
  return raw;
}

/** 票据有效期：30 天不活动即失效；即便一直在用，最长也只能活 90 天（之后需重新登录） */
export const TICKET_IDLE_SEC = 30 * 24 * 3600;
export const TICKET_MAX_AGE_SEC = 90 * 24 * 3600;

export function checkTicket(db: Db, raw: string): boolean {
  if (!raw) return false;
  ensure(db);
  const now = Math.floor(Date.now() / 1000);
  const hash = hashTicket(raw);
  const row = db.raw.prepare("SELECT id, created_at, last_used_at FROM panel_tickets WHERE hash = ?").get(hash) as any;
  if (!row) return false;
  const lastUsed = Number(row.last_used_at || 0);
  const createdAt = Number(row.created_at || 0);
  if (now - lastUsed > TICKET_IDLE_SEC || now - createdAt > TICKET_MAX_AGE_SEC) {
    /* 过期即删：不留死票据在库里 */
    db.raw.prepare("DELETE FROM panel_tickets WHERE id = ?").run(row.id);
    return false;
  }
  db.raw.prepare("UPDATE panel_tickets SET last_used_at = ? WHERE id = ?").run(now, row.id);
  return true;
}

export function revokeTicket(db: Db, raw: string): void {
  ensure(db);
  db.raw.prepare("DELETE FROM panel_tickets WHERE hash = ?").run(hashTicket(raw));
}

export function revokeAllTickets(db: Db): void {
  ensure(db);
  db.raw.prepare("DELETE FROM panel_tickets").run();
}

export function ticketCount(db: Db): number {
  ensure(db);
  const row = db.raw.prepare("SELECT COUNT(*) AS n FROM panel_tickets").get() as any;
  return Number(row?.n ?? 0);
}
