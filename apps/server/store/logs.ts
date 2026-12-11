import { all, get, run, type Db } from "#server/store/db.ts";
import { markLogged } from "#server/store/reqlog.ts";
import { nowSec } from "#server/utils.ts";
import type { RequestLogRow, TokenUsage } from "#server/types.ts";

export interface LogQuery {
  limit?: number;
  offset?: number;
  keyId?: number;
  accountId?: number;
  audit?: string;
  sessionId?: string;
  protocol?: string;
}

export function insertRequestLog(db: Db, row: Partial<RequestLogRow> & { reqId: string; ts: number }): void {
  try {
    insertRequestLogUnsafe(db, row);
    markLogged(row.reqId);
  } catch (e: any) {
    /* 日志写失败不该影响请求本身；但要留痕，不然"为什么没日志"永远查不出来 */
    try {
      console.error("[cgw] 写请求日志失败 req=" + row.reqId + ": " + (e?.message ?? e));
    } catch { /* ignore */ }
  }
}

function insertRequestLogUnsafe(db: Db, row: Partial<RequestLogRow> & { reqId: string; ts: number }): void {
  /* 一个 req_id 只留一行：兜底占位日志会被路由的真实日志覆盖 */
  if (row.reqId) run(db, "DELETE FROM request_logs WHERE req_id = ?", row.reqId);
  const u: TokenUsage = row.usage ?? { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };
  run(db,
    `INSERT INTO request_logs (req_id, ts, protocol, model, sent_model, response_model, model_audit, engine_ok, account_id, key_id,
      session_id, thread_id, status, outcome, error_code, latency_ms, input_tokens, cached_input_tokens, cache_write_tokens,
      output_tokens, reasoning_tokens, total_tokens, reasoning_stripped, client_ip, user_agent, detail,
      service_tier, reasoning_effort, prompt_fingerprint, ttft_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    row.reqId, row.ts, row.protocol ?? "", row.model ?? "", row.sentModel ?? "", row.responseModel ?? "",
    row.modelAudit ?? "unknown", row.engineOk === null || row.engineOk === undefined ? null : (row.engineOk ? 1 : 0),
    row.accountId ?? null, row.keyId ?? null, row.sessionId ?? "", row.threadId ?? "",
    row.status ?? 0, row.outcome ?? "", row.errorCode ?? "", row.latencyMs ?? 0,
    u.inputTokens, u.cachedInputTokens, u.cacheWriteInputTokens, u.outputTokens, u.reasoningTokens, u.totalTokens,
    row.reasoningStripped ?? 0, row.clientIp ?? "", row.userAgent ?? "", (row.detail ?? "").slice(0, 2000),
    row.serviceTier ?? "", row.reasoningEffort ?? "", row.promptFingerprint ?? "", row.ttftMs ?? null);
}

/** 这个 reqId 是否已经写过日志（兜底判定用） */
export function hasLogFor(db: Db, reqId: string): boolean {
  if (!reqId) return false;
  const r = get<{ n: number }>(db, "SELECT COUNT(*) AS n FROM request_logs WHERE req_id = ?", reqId);
  return (r?.n ?? 0) > 0;
}

export function queryRequestLogs(db: Db, q: LogQuery): any[] {
  const where: string[] = ["1=1"];
  const args: any[] = [];
  if (q.keyId) { where.push("key_id = ?"); args.push(q.keyId); }
  if (q.accountId) { where.push("account_id = ?"); args.push(q.accountId); }
  if (q.audit) { where.push("model_audit = ?"); args.push(q.audit); }
  if (q.sessionId) { where.push("(session_id = ? OR thread_id = ?)"); args.push(q.sessionId, q.sessionId); }
  if (q.protocol) { where.push("protocol = ?"); args.push(q.protocol); }
  const limit = Math.min(500, Math.max(1, q.limit ?? 100));
  const offset = Math.max(0, q.offset ?? 0);
  args.push(limit, offset);
  return all<any>(db,
    `SELECT id, req_id AS reqId, ts, protocol, model, sent_model AS sentModel, response_model AS responseModel,
        model_audit AS modelAudit, engine_ok AS engineOk, account_id AS accountId, key_id AS keyId,
        session_id AS sessionId, thread_id AS threadId, status, outcome, error_code AS errorCode, latency_ms AS latencyMs,
        input_tokens AS inputTokens, cached_input_tokens AS cachedInputTokens, cache_write_tokens AS cacheWriteTokens,
        output_tokens AS outputTokens, reasoning_tokens AS reasoningTokens, total_tokens AS totalTokens,
        reasoning_stripped AS reasoningStripped, client_ip AS clientIp, user_agent AS userAgent, detail,
        service_tier AS serviceTier, reasoning_effort AS reasoningEffort, prompt_fingerprint AS promptFingerprint,
        ttft_ms AS ttftMs
      FROM request_logs WHERE ${where.join(" AND ")} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`, ...args);
}

export function auditSummary(db: Db, hours = 24): { audit: string; count: number }[] {
  return all<{ audit: string; count: number }>(db,
    `SELECT model_audit AS audit, COUNT(*) AS count FROM request_logs WHERE ts >= ? GROUP BY model_audit`,
    nowSec() - hours * 3600);
}

export function tokenSummary(db: Db, hours = 24): { requests: number; input: number; output: number; cached: number; reasoning: number } {
  const r = get<any>(db,
    `SELECT COUNT(*) AS requests, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
            SUM(cached_input_tokens) AS cached, SUM(reasoning_tokens) AS reasoning
     FROM request_logs WHERE ts >= ?`, nowSec() - hours * 3600);
  return { requests: r?.requests ?? 0, input: r?.input ?? 0, output: r?.output ?? 0, cached: r?.cached ?? 0, reasoning: r?.reasoning ?? 0 };
}

export class RuntimeLogBuffer {
  private db: Db;
  private pending: Array<{ ts: number; level: string; msg: string }> = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(db: Db) {
    this.db = db;
    this.timer = setInterval(() => this.flush(), 400);
    this.timer.unref?.();
  }

  add(level: string, msg: string): void {
    this.pending.push({ ts: nowSec(), level, msg: msg.slice(0, 1000) });
    if (this.pending.length > 500) this.flush();
  }

  flush(): void {
    if (!this.pending.length) return;
    const rows = this.pending;
    this.pending = [];
    for (const r of rows) {
      try { run(this.db, "INSERT INTO runtime_logs (ts, level, msg) VALUES (?,?,?)", r.ts, r.level, r.msg); } catch { /* 日志写失败不致命 */ }
    }
  }

  query(limit = 200): any[] {
    return all<any>(this.db, "SELECT ts, level, msg FROM runtime_logs ORDER BY id DESC LIMIT ?", Math.min(1000, limit));
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.flush();
  }
}

export function addKeyUsage(db: Db, keyId: number, usage: TokenUsage, day: string): void {
  run(db,
    `INSERT INTO api_key_usage (key_id, day, requests, input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, reasoning_tokens, total_tokens)
     VALUES (?,?,1,?,?,?,?,?,?)
     ON CONFLICT(key_id, day) DO UPDATE SET
       requests = requests + 1,
       input_tokens = input_tokens + excluded.input_tokens,
       cached_input_tokens = cached_input_tokens + excluded.cached_input_tokens,
       cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
       output_tokens = output_tokens + excluded.output_tokens,
       reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
       total_tokens = total_tokens + excluded.total_tokens`,
    keyId, day, usage.inputTokens, usage.cachedInputTokens, usage.cacheWriteInputTokens,
    usage.outputTokens, usage.reasoningTokens, usage.totalTokens);
}
