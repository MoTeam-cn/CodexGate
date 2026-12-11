import { ERR } from "#server/constants.ts";
import { lowerHeaders } from "#server/utils.ts";

export type FailKind =
  | "auth" | "cloudflare" | "workspace" | "usage_limit" | "quota" | "rate_limit"
  | "overloaded" | "context" | "policy" | "model_not_found" | "client" | "server" | "unknown";

export interface FailInfo {
  kind: FailKind;
  code: string;
  message: string;
  resetsAt: number | null;
  windowMin: number | null;
  planType: string | null;
  retryAfterSec: number | null;
}

/** 剥掉 message 里的 JSON 外壳（{"detail":"…"} / {"error":{"message":"…"}}），拿最里层的人话 */
function cleanMessage(errorMessage: unknown, detail: unknown, bodyText: string): string {
  let text = typeof errorMessage === "string" && errorMessage ? errorMessage : "";
  if (!text && typeof detail === "string") text = detail;
  if (!text) text = bodyText.slice(0, 400);

  for (let depth = 0; depth < 3; depth++) {
    const t = text.trim();
    if (!t.startsWith("{")) break;
    try {
      const json = JSON.parse(t);
      const inner = json?.detail ?? json?.error?.message ?? json?.message ?? null;
      if (typeof inner !== "string" || !inner || inner === text) break;
      text = inner;
    } catch {
      break;
    }
  }
  return text;
}

/** 把一次上游失败归类（对齐 codex-api/src/api_bridge.rs 的分类表） */
export function classifyFailure(status: number, bodyText: string, headers: Record<string, string | string[] | undefined>): FailInfo {
  const lh = lowerHeaders(headers as Record<string, unknown>);
  const retryAfter = Number(lh["retry-after"] ?? "") || null;
  let parsed: any = null;
  try { parsed = JSON.parse(bodyText); } catch { /* 非 JSON */ }
  const error = parsed?.error ?? parsed?.response?.error ?? null;
  const code = String(error?.code ?? "");
  const type = String(error?.type ?? "");
  /*
   * 上游有两种错误形状：
   *   {"error":{"message":...}}                 ← 常规
   *   {"detail":"Unsupported parameter: …"}     ← FastAPI 风格的 400
   * 而且这里的 message 有时是"JSON 套 JSON"（网关自己转译时会包一层），
   * 直接透给用户就是一串转义双引号 —— 这里统一拆成人话。
   */
  const message = cleanMessage(error?.message, parsed?.detail, bodyText);
  const resetsAt = Number(error?.resets_at ?? 0) || null;
  const windowMin = Number(error?.limit_window_minutes ?? 0) || null;
  const planType = error?.plan_type ? String(error.plan_type) : null;

  const base = { code, message, resetsAt, windowMin, planType, retryAfterSec: retryAfter };

  if (status === 401) return { kind: "auth", ...base };
  if (status === 403) {
    if (/cloudflare/i.test(bodyText) && /blocked/i.test(bodyText)) return { kind: "cloudflare", ...base };
    if (code === ERR.workspaceDenied || code === ERR.workspaceAccessDenied) return { kind: "workspace", ...base };
    if (code === ERR.accessProgram) return { kind: "policy", ...base };
    return { kind: "auth", ...base };
  }
  if (status === 429) {
    if (type === ERR.usageLimitReached) return { kind: "usage_limit", ...base };
    if (type === ERR.usageNotIncluded) return { kind: "quota", ...base };
    if (code === ERR.insufficientQuota || code === ERR.creditBalanceExhausted || code === ERR.organizationUsageLimit) {
      return { kind: "quota", ...base };
    }
    return { kind: "rate_limit", ...base };
  }
  if (status === 400 || status === 422) {
    if (code === ERR.contextExceeded || /context window|context_length/i.test(message)) return { kind: "context", ...base };
    if (code === ERR.cyberPolicy || code === ERR.bioPolicy || code === ERR.misalignment || code === ERR.invalidPrompt) {
      return { kind: "policy", ...base };
    }
    if (code === "model_not_found" || /does not exist|unknown model|unsupported model/i.test(message)) {
      return { kind: "model_not_found", ...base };
    }
    return { kind: "client", ...base };
  }
  if (status === 503) return { kind: "overloaded", ...base };
  if (status >= 500) return { kind: "server", ...base };
  return { kind: "unknown", ...base };
}

/** 冷却秒数：账号级惩罚，客户端错误不牵连账号 */
export function cooldownSeconds(kind: FailKind): number {
  switch (kind) {
    case "auth": return 600;
    case "cloudflare": return 1800;
    case "rate_limit": return 60;
    case "overloaded": return 30;
    case "server": return 30;
    case "unknown": return 30;
    default: return 0;
  }
}

/** 该失败是否值得换号重试 */
export function shouldFailover(kind: FailKind): boolean {
  return kind === "auth" || kind === "cloudflare" || kind === "rate_limit" || kind === "overloaded" || kind === "server" || kind === "unknown" || kind === "workspace";
}

/** 是否属于"额度耗尽"（要封印而不是冷却） */
export function isExhaustion(kind: FailKind): boolean {
  return kind === "usage_limit" || kind === "quota";
}

/** 封印到什么时候：优先上游给的重置时刻，其次按窗口推算，封顶 6 小时 */
export function sealUntil(resetsAt: number | null, windowMin: number | null, now = Math.floor(Date.now() / 1000)): number {
  const cap = now + 6 * 3600;
  if (resetsAt && resetsAt > now) return Math.min(resetsAt, cap);
  if (windowMin && windowMin > 0) return Math.min(now + windowMin * 60, cap);
  return Math.min(now + 1800, cap);
}
