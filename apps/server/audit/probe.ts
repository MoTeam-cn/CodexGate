import { randomInt } from "node:crypto";
import { responsesUrlForBase } from "#server/oauth.ts";
import { requestBuffer } from "#server/net/request.ts";
import { accountBearer } from "#server/pool/credentials.ts";
import { getHeader, injectIdentity } from "#server/guard.ts";
import { H } from "#server/constants.ts";
import { nowSec } from "#server/utils.ts";
import type { Account, Config } from "#server/types.ts";
import type { Logger } from "#server/logger.ts";

export interface ProbeResult {
  accountId: number;
  model: string;
  /** 上游自报的模型（流式终态事件里带的），用来顺手校验有没有掺水 */
  servedModel?: string;
  /** 首字节耗时（毫秒），比总耗时更能反映"降智/排队" */
  ttftMs?: number;
  at: number;
  ok: boolean;
  latencyMs: number;
  status: number;
  degraded: boolean;
  message: string;
  challenge: string;
  expected: string;
  got: string;
}

const probeState = new Map<number, ProbeResult>();

export function probeResults(): ProbeResult[] {
  return [...probeState.values()].sort((a, b) => a.accountId - b.accountId);
}

const TEMPLATE = [
  "Calculate and respond with ONLY the number, nothing else.",
  "",
  "Q: 3 + 5 = ?",
  "A: 8",
  "",
  "Q: 12 - 7 = ?",
  "A: 5",
  "",
  "Q: {A} {OP} {B} = ?",
  "A:"
].join("\n");

/** 随机算术题：确定性、便宜（~30 token）、模型被掉包成小模型时最先露馅 */
export function generateChallenge(): { prompt: string; expected: string } {
  const a = randomInt(1, 51);
  const b = randomInt(1, 51);
  if (randomInt(0, 2) === 0) {
    return { prompt: TEMPLATE.replace("{A}", String(a)).replace("{OP}", "+").replace("{B}", String(b)), expected: String(a + b) };
  }
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return { prompt: TEMPLATE.replace("{A}", String(hi)).replace("{OP}", "-").replace("{B}", String(lo)), expected: String(hi - lo) };
}

export function validateChallenge(text: string, expected: string): boolean {
  if (!text || !expected) return false;
  const numbers = text.match(/-?\d+/g) ?? [];
  return numbers.includes(expected);
}

function extractText(body: any): string {
  const out = body?.output ?? body?.response?.output ?? [];
  const parts: string[] = [];
  for (const item of out) {
    for (const c of item?.content ?? []) {
      if (typeof c?.text === "string") parts.push(c.text);
    }
  }
  if (parts.length) return parts.join("\n");
  if (typeof body?.output_text === "string") return body.output_text;
  return "";
}

export async function runProbe(cfg: Config, account: Account, model: string): Promise<ProbeResult> {
  const started = Date.now();
  const { prompt, expected } = generateChallenge();
  const pairs = [
    { name: H.originator, value: cfg.fingerprintOriginator },
    { name: H.userAgent, value: cfg.fingerprintOriginator + "/" + cfg.fingerprintUaVersion }
  ];
  injectIdentity(pairs, cfg);
  const headers: Record<string, string> = {
    authorization: "Bearer " + accountBearer(account),
    "content-type": "application/json",
    accept: "application/json",
    originator: getHeader(pairs, H.originator),
    "user-agent": getHeader(pairs, H.userAgent)
  };
  if (account.accountId) headers["chatgpt-account-id"] = account.accountId;

  const body = JSON.stringify({
    model,
    /* 上游 /responses 强制要求流式：stream:false 会直接回 400 "Stream must be set to true" */
    stream: true,
    store: false,
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: prompt }] }],
    instructions: "You are a channel health-check endpoint. Answer the arithmetic challenge exactly and briefly.",
    tool_choice: "auto",
    parallel_tool_calls: false,
    include: []
  });

  const res = await requestBuffer(responsesUrlForBase(cfg.upstreamBase), {
    cfg, method: "POST", headers, body, timeoutMs: 45000, maxBytes: 4 * 1024 * 1024
  });
  const latencyMs = Date.now() - started;
  const text = res.body.toString("utf8");
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* 非 JSON */ }

  /* 流式响应：把 SSE 里所有 data: 抽出来，拼 delta、拿终态事件里的 model 与 usage */
  let sseText = "";
  let servedModel = "";
  let usage: any = null;
  let ttftMs: number | undefined;
  if (res.status === 200 && /^data:/m.test(text)) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let ev: any;
      try { ev = JSON.parse(payload); } catch { continue; }
      if (ev?.type === "response.output_text.delta" && typeof ev.delta === "string") {
        if (ttftMs === undefined) ttftMs = Date.now() - started;
        sseText += ev.delta;
      }
      if (ev?.type === "response.completed" || ev?.type === "response.incomplete" || ev?.type === "response.failed") {
        servedModel = String(ev?.response?.model ?? "");
        usage = ev?.response?.usage ?? null;
      }
      if (ev?.type === "error") { parsed = parsed ?? { error: ev.error ?? ev }; }
      if (ev?.model && !servedModel) servedModel = String(ev.model);
    }
  }
  const got = (sseText || extractText(parsed) || (res.status === 200 ? "" : text)).slice(0, 200) || "（空响应）";
  const ok = res.status === 200 && validateChallenge(got, expected);
  const errCode = String(parsed?.error?.code ?? parsed?.code ?? "");
  const errDetail = String(parsed?.detail ?? parsed?.error?.message ?? "");
  let message: string;
  if (ok) message = latencyMs >= 6000 ? "通过，但响应偏慢（可能被降智）" : "通过";
  else if (errCode === "model_not_found" || /model is not supported|model_not_found/i.test(errDetail + text)) {
    message = "该账号不支持模型 " + model + "，请从模型列表里换一个再测";
  } else if (res.status === 401 || res.status === 403) {
    message = "鉴权被拒（HTTP " + res.status + "）：" + errDetail.slice(0, 100);
  } else if (res.status !== 200) {
    message = "上游返回 HTTP " + res.status + "：" + (errDetail || text).slice(0, 120);
  } else {
    message = "回答不对（题目 " + expected + "，模型答 " + got.slice(0, 40) + "）";
  }
  const result: ProbeResult = {
    accountId: account.id, model,
    servedModel: servedModel || undefined,
    ttftMs,
    at: nowSec(), ok, latencyMs, status: res.status,
    degraded: ok && latencyMs >= 6000,
    message: ok && usage ? message + "（输入 " + (usage.input_tokens ?? "?") + " / 输出 " + (usage.output_tokens ?? "?") + " tokens）" : message,
    challenge: prompt.split("\n").pop() ?? "", expected, got: got.slice(0, 80)
  };
  probeState.set(account.id, result);
  return result;
}

export function startProbeLoop(cfg: Config, log: Logger, listActive: () => Account[], pickModel: (a: Account) => string): NodeJS.Timeout | null {
  if (!cfg.probeEnabled) return null;
  const timer = setInterval(async () => {
    const accounts = listActive();
    for (const a of accounts) {
      try {
        const model = pickModel(a);
        if (!model) { log.warn("探活跳过 account=" + a.id + "：该账号还没有模型列表"); continue; }
        const r = await runProbe(cfg, a, model);
        if (!r.ok) log.warn("探活失败 account=" + a.id + " " + r.message);
      } catch (e: any) {
        log.warn("探活异常 account=" + a.id + ": " + e.message);
        probeState.set(a.id, { accountId: a.id, model: pickModel(a), at: nowSec(), ok: false, latencyMs: 0, status: 0, degraded: false, message: "探活异常：" + e.message.slice(0, 120), challenge: "", expected: "", got: "" });
      }
    }
  }, cfg.probeIntervalSec * 1000);
  timer.unref?.();
  return timer;
}
