import { MODEL_VARIANT_SUFFIXES } from "../constants.ts";

/** 别名归一：小写、去 -latest、去日期后缀。只服务审计比对，不参与路由 */
export function normalizeModelName(model: string): string {
  let m = String(model ?? "").trim().toLowerCase();
  if (!m) return "";
  for (const re of MODEL_VARIANT_SUFFIXES) m = m.replace(re, "");
  return m;
}

export type Verdict = "match" | "variant" | "mismatch" | "unknown";

/** 三级判定：完全一致 / 变体等价（不告警）/ 不同族（疑似掺水） */
export function modelVerdict(sentModel: string, responseModel: string): Verdict {
  const sent = String(sentModel ?? "").trim();
  const resp = String(responseModel ?? "").trim();
  if (!resp) return "unknown";
  if (!sent) return "unknown";
  if (sent.toLowerCase() === resp.toLowerCase()) return "match";
  if (normalizeModelName(sent) === normalizeModelName(resp)) return "variant";
  return "mismatch";
}

const TERMINAL_EVENTS = new Set([
  "response.completed", "response.done", "response.failed", "response.incomplete",
  "response.cancelled", "response.canceled"
]);

function firstString(obj: any, paths: string[]): string {
  for (const p of paths) {
    let cur = obj;
    for (const part of p.split(".")) {
      if (cur === null || typeof cur !== "object") { cur = undefined; break; }
      cur = cur[part];
    }
    if (typeof cur === "string" && cur.trim()) return cur.trim();
  }
  return "";
}

/**
 * 响应自报模型观察器：终态事件优先，否则取第一条声明；声明不一致标 conflict。
 * 观察逻辑不进入转发路径 —— 出问题只影响审计，不影响客户端拿到的字节。
 */
export class ModelAudit {
  private first = "";
  private terminal = "";
  private conflict = false;
  private firstTier = "";
  private terminalTier = "";
  private tierConflict = false;
  private frames = 0;

  observe(payload: any, eventType = ""): void {
    if (!payload || typeof payload !== "object") return;
    this.frames++;
    const model = firstString(payload, ["response.model", "model", "message.model", "modelVersion", "response.modelVersion"]);
    if (!model) return;
    const terminal = TERMINAL_EVENTS.has(eventType);
    const current = this.model();
    if (current && current.toLowerCase() !== model.toLowerCase()) this.conflict = true;
    if (terminal) this.terminal = model;
    else if (!this.first) this.first = model;

    const tierRaw = firstString(payload, ["response.service_tier", "service_tier", "message.usage.speed", "usage.speed"]);
    if (tierRaw) {
      const tier = tierRaw.toLowerCase();
      if (terminal) this.terminalTier = tier;
      else if (!this.firstTier) this.firstTier = tier;
      else if (this.firstTier !== tier) this.tierConflict = true;
    }
  }

  model(): string {
    return this.terminal || this.first;
  }

  /** 上游实际处理档位；非终态声明互相矛盾时视为不可知 */
  serviceTier(): string {
    if (this.terminalTier) return this.terminalTier;
    if (this.tierConflict) return "";
    return this.firstTier;
  }

  hasConflict(): boolean {
    return this.conflict;
  }

  frameCount(): number {
    return this.frames;
  }
}

/** 从非流式响应体里抽 usage（六维） */
export function usageFromResponseBody(body: any): {
  inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number;
  outputTokens: number; reasoningTokens: number; totalTokens: number;
} {
  const u = body?.usage ?? body?.response?.usage ?? {};
  const ids = u.input_tokens_details ?? {};
  const ods = u.output_tokens_details ?? {};
  const inputTokens = Number(u.input_tokens ?? 0) || 0;
  const cachedInputTokens = Number(ids.cached_tokens ?? 0) || 0;
  const cacheWriteInputTokens = Number(ids.cache_write_tokens ?? 0) || 0;
  const outputTokens = Number(u.output_tokens ?? 0) || 0;
  const reasoningTokens = Number(ods.reasoning_tokens ?? 0) || 0;
  const totalTokens = Number(u.total_tokens ?? inputTokens + outputTokens) || 0;
  return { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, reasoningTokens, totalTokens };
}
