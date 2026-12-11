import { MODEL_VARIANT_SUFFIXES } from "#server/constants.ts";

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

/**
 * 从响应体里抽 usage（六维）。
 *
 * 口径说明（对齐 sub2api / codex 的字段命名，三种协议都吃）：
 *   Responses API : usage.input_tokens + input_tokens_details.cached_tokens / reasoning_tokens
 *   Chat Completions: usage.prompt_tokens + prompt_tokens_details.cached_tokens
 *   Anthropic 风格 : cache_read_input_tokens / cache_creation_input_tokens
 * 其中 `inputTokens` 是上游自报的输入总量（Responses 口径已含缓存命中的部分），
 * cached / cacheWrite 是它的**子集**，所以展示时是"输入（其中缓存）"而不是相加。
 */
export function usageFromResponseBody(body: any): {
  inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number;
  outputTokens: number; reasoningTokens: number; totalTokens: number;
} {
  const u = body?.usage ?? body?.response?.usage ?? body?.data?.usage ?? {};
  const ids = u.input_tokens_details ?? u.prompt_tokens_details ?? {};
  const ods = u.output_tokens_details ?? u.completion_tokens_details ?? {};
  const num = (...vs: any[]) => {
    for (const v of vs) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return 0;
  };

  const cachedInputTokens = num(ids.cached_tokens, u.cached_input_tokens, u.cache_read_input_tokens);
  const cacheWriteInputTokens = num(ids.cache_write_tokens, u.cache_creation_input_tokens);
  /* Anthropic 口径把缓存读/写单列，输入总量要加回去 */
  const freeInput = num(u.input_tokens, u.prompt_tokens);
  const inputTokens = u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined
    ? freeInput + cachedInputTokens + cacheWriteInputTokens
    : freeInput;
  const outputTokens = num(u.output_tokens, u.completion_tokens);
  const reasoningTokens = num(ods.reasoning_tokens, u.reasoning_tokens);
  const totalTokens = num(u.total_tokens) || inputTokens + outputTokens;
  return { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, reasoningTokens, totalTokens };
}
