import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT '',
  email TEXT,
  plan_type TEXT,
  account_id TEXT,
  user_id TEXT,
  auth_mode TEXT NOT NULL DEFAULT 'oauth',
  access_token TEXT,
  refresh_token TEXT,
  id_token TEXT,
  api_key TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  weight INTEGER NOT NULL DEFAULT 1,
  disabled_reason TEXT,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  exhausted_until INTEGER NOT NULL DEFAULT 0,
  primary_used REAL,
  primary_window_min INTEGER,
  primary_reset_at INTEGER,
  secondary_used REAL,
  secondary_window_min INTEGER,
  secondary_reset_at INTEGER,
  credits_balance TEXT,
  credits_unlimited INTEGER,
  usage_checked_at INTEGER,
  usage_raw TEXT,
  usage_norm TEXT,
  usage_error TEXT,
  fingerprint_seed TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_refresh INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_error_at INTEGER,
  inflight INTEGER NOT NULL DEFAULT 0,
  egress_ip TEXT,
  egress_colo TEXT,
  egress_loc TEXT,
  protocols TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS account_models (
  account_id INTEGER PRIMARY KEY,
  body TEXT NOT NULL,
  etag TEXT,
  fetched_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  use_codex_fingerprint INTEGER NOT NULL DEFAULT 1,
  reasoning_conflict TEXT,
  model_allow TEXT NOT NULL DEFAULT '',
  rpm INTEGER NOT NULL DEFAULT 0,
  daily_tokens INTEGER NOT NULL DEFAULT 0,
  passthrough_key TEXT,
  protocols TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS api_key_usage (
  key_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, day)
);
CREATE TABLE IF NOT EXISTS request_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  req_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  protocol TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  sent_model TEXT NOT NULL DEFAULT '',
  response_model TEXT NOT NULL DEFAULT '',
  model_audit TEXT NOT NULL DEFAULT 'unknown',
  engine_ok INTEGER,
  account_id INTEGER,
  key_id INTEGER,
  session_id TEXT NOT NULL DEFAULT '',
  thread_id TEXT NOT NULL DEFAULT '',
  status INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  latency_ms INTEGER NOT NULL DEFAULT 0,
  ttft_ms INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_stripped INTEGER NOT NULL DEFAULT 0,
  client_ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  service_tier TEXT NOT NULL DEFAULT '',
  reasoning_effort TEXT NOT NULL DEFAULT '',
  prompt_fingerprint TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_logs_ts ON request_logs (ts DESC);
CREATE INDEX IF NOT EXISTS idx_logs_mismatch ON request_logs (ts DESC) WHERE model_audit = 'mismatch';
CREATE TABLE IF NOT EXISTS runtime_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  level TEXT NOT NULL,
  msg TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sticky_bindings (
  session_key TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  touched_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS turn_state_origins (
  session_key TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS model_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  body TEXT NOT NULL,
  etag TEXT,
  fetched_at INTEGER NOT NULL,
  account_id INTEGER
);
`;

function ensureColumn(db: DatabaseSync, table: string, column: string, decl: string): void {
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (cols.some((c) => c.name === column)) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  } catch { /* 迁移失败不阻塞启动 */ }
}

export interface Db {
  raw: DatabaseSync;
  path: string;
}

export function openDb(dataDir: string): Db {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "gateway.db");
  const raw = new DatabaseSync(file);
  raw.exec("PRAGMA journal_mode = WAL");
  raw.exec("PRAGMA busy_timeout = 5000");
  raw.exec("PRAGMA foreign_keys = ON");
  raw.exec(SCHEMA);
  /* 老库补列：SQLite 没有 ADD COLUMN IF NOT EXISTS，用 PRAGMA 探测 */
  ensureColumn(raw, "request_logs", "service_tier", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(raw, "request_logs", "reasoning_effort", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(raw, "request_logs", "prompt_fingerprint", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(raw, "accounts", "usage_norm", "TEXT");
  ensureColumn(raw, "accounts", "egress_ip", "TEXT");
  ensureColumn(raw, "accounts", "egress_colo", "TEXT");
  ensureColumn(raw, "accounts", "egress_loc", "TEXT");
  /* 协议白名单：空字符串 = 不限制；否则是逗号分隔的 responses,chat,images,models,usage */
  ensureColumn(raw, "accounts", "protocols", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(raw, "api_keys", "protocols", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(raw, "accounts", "user_id", "TEXT");
  ensureColumn(raw, "request_logs", "ttft_ms", "INTEGER");
  /* 一条请求一行日志：靠 req_id 去重（见 logs.ts 的先删后插） */
  raw.exec("CREATE INDEX IF NOT EXISTS idx_request_logs_req ON request_logs(req_id)");
  /* 旧版本每个请求都会多写一条 error_code=unlogged 的占位行（已修），这里清掉历史噪音 */
  try {
    raw.exec("DELETE FROM request_logs WHERE error_code = 'unlogged'");
  } catch {
    /* 老库没有这一列也无所谓 */
  }
  return { raw, path: file };
}

export function all<T>(db: Db, sql: string, ...params: any[]): T[] {
  return db.raw.prepare(sql).all(...params) as unknown as T[];
}

export function get<T>(db: Db, sql: string, ...params: any[]): T | undefined {
  return db.raw.prepare(sql).get(...params) as unknown as T | undefined;
}

export function run(db: Db, sql: string, ...params: any[]): void {
  db.raw.prepare(sql).run(...params);
}
