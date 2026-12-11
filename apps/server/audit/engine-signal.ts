import { getPath, isPlainObject, lowerHeaders } from "#server/utils.ts";
import type { EngineSignal } from "#server/types.ts";

export type SignalVerdict = "engine_ok" | "engine_missing" | "not_evaluated";

function matches(signal: EngineSignal, headers: Record<string, string>, body: unknown): boolean {
  if (signal.type === "header_exact") {
    return signal.match.some((m) => String(headers[m.toLowerCase()] ?? "").trim() !== "");
  }
  if (signal.type === "header_prefix") {
    const keys = Object.keys(headers).map((k) => k.toLowerCase());
    return signal.match.some((p) => keys.some((k) => k.startsWith(p.toLowerCase())));
  }
  if (signal.type === "body_path") {
    if (!isPlainObject(body)) return false;
    return signal.match.some((p) => getPath(body, p) !== undefined);
  }
  return false;
}

/**
 * 引擎指纹：真 Codex 后端响应必带 x-codex-* 家族头。
 * 信号表 AND 组合、行内 OR；无任何 required 信号时视为不评估。
 */
export function evaluateEngine(headers: Record<string, string | string[] | undefined>, body: unknown, signals: EngineSignal[]): SignalVerdict {
  const required = signals.filter((s) => s.required);
  if (!required.length) return "not_evaluated";
  const lh = lowerHeaders(headers as Record<string, unknown>);
  for (const s of required) {
    if (!matches(s, lh, body)) return "engine_missing";
  }
  return "engine_ok";
}

/** 入站方向：请求方是不是真 Codex 客户端（同一张信号表，方向相反） */
export function evaluateInboundEngine(headers: Record<string, string | string[] | undefined>, body: unknown, signals: EngineSignal[]): SignalVerdict {
  return evaluateEngine(headers, body, signals);
}
