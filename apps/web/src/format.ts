/**
 * 时长与人话格式化。
 *
 * 日志里的耗时动不动六位数毫秒（108693ms），列宽一撑就换行，谁也读不出量级。
 * 这里按量级给不同精度：<1s 用毫秒，<60s 用秒（1 位小数），再往上用分/时。
 */
export function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return Math.round(ms) + "ms";
  if (ms < 10000) return (ms / 1000).toFixed(2) + "s";
  if (ms < 60000) return (ms / 1000).toFixed(1) + "s";
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  if (m < 60) return s ? m + "m " + s + "s" : m + "m";
  const h = Math.floor(m / 60);
  return h + "h " + (m % 60) + "m";
}

/**
 * 出字速度（token/s）。
 *
 * 分母用「总耗时 − 首字耗时」：模型思考+排队的首字延迟不算吐字速度，
 * 否则一个思考很久、输出很短的回答会算出个位数，看着像坏掉了。
 */
export function fmtSpeed(outputTokens: number, latencyMs: number, ttftMs?: number | null): string {
  const total = Number(latencyMs) || 0;
  const ttft = Number(ttftMs ?? 0) || 0;
  /* 首字占了全部耗时 = 没有可测的生成阶段，别硬算一个漂亮但没意义的数 */
  if (ttft > 0 && ttft >= total) return "—";
  const genMs = total - (ttft > 0 ? ttft : 0);
  if (!outputTokens || genMs <= 0) return "—";
  const tps = (outputTokens * 1000) / genMs;
  if (!Number.isFinite(tps) || tps <= 0) return "—";
  return (tps >= 100 ? tps.toFixed(0) : tps.toFixed(1)) + " tok/s";
}

/**
 * 服务档位显示名：上游返回的是请求值（priority/flex），
 * 面板上把 priority 标成 Fast（就是 Codex 的 Fast 模式，2x speed, increased usage）。
 */
export function fmtServiceTier(tier: string | null | undefined): string {
  const t = String(tier ?? "").trim();
  if (!t) return "-";
  const low = t.toLowerCase();
  if (low === "priority" || low === "fast") return "Fast (priority)";
  if (low === "flex") return "Flex";
  if (low === "ultrafast") return "Ultra Fast";
  return t;
}
