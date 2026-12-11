import crypto from "node:crypto";
import { H, CODEX_ACCEPT_ENCODING } from "#server/constants.ts";
import { getHeader, setHeader, type HeaderPair } from "#server/guard.ts";
import type { HeaderMode } from "#server/types.ts";

/**
 * 上游请求头白名单：真 Codex 只会发这些。
 * 白名单之外的一律不带上游 —— 特别是 x-stainless-*（OpenAI 各语言 SDK 都会带）、
 * anthropic-*、sec-fetch-*、accept-language、referer，这些是"这是反代在转发第三方 SDK"
 * 最直白的证据，也是被降智/风控的常见触发点。
 */
const ALLOW_EXACT = new Set([
  "authorization", "content-type", "accept", "accept-encoding",
  "originator", "user-agent",
  "session-id", "thread-id", "session_id", "conversation_id",
  "x-client-request-id", "x-codex-turn-state", "x-codex-beta-features", "x-codex-exclude",
  "x-codex-routing-hint", "x-codex-window-id", "x-codex-installation-id",
  "x-codex-parent-thread-id", "x-codex-turn-metadata", "x-openai-subagent",
  "x-oai-attestation", "chatgpt-account-id", "openai-beta",
  "x-openai-internal-codex-residency", "x-openai-internal-codex-responses-lite"
]);
const ALLOW_PREFIX = ["x-codex-"];

/** 明确要剥掉的"第三方客户端痕迹" */
const DROP_PATTERNS = [
  /^x-stainless-/i,
  /^anthropic-/i,
  /^sec-fetch-/i,
  /^sec-ch-/i,
  /^(referer|origin|dnt|pragma|cache-control|accept-language|priority|x-forwarded-|x-real-ip|via|forwarded)$/i
];

function isAllowedHeader(name: string): boolean {
  const lk = name.toLowerCase();
  if (ALLOW_EXACT.has(lk)) return true;
  return ALLOW_PREFIX.some((p) => lk.startsWith(p));
}

/**
 * 头归一化：
 *   canonical —— 严格白名单（推荐：和真 Codex 的发包集合一致）
 *   union     —— 白名单 + 其他 x-* 自定义头（保留扩展，但挡掉 SDK 痕迹）
 *   off       —— 原样透传（仅排障用）
 */
export function normalizeHeaders(pairs: HeaderPair[], mode: HeaderMode): { pairs: HeaderPair[]; dropped: string[] } {
  if (mode === "off") return { pairs, dropped: [] };
  const dropped: string[] = [];
  const out: HeaderPair[] = [];
  const seen = new Set<string>();
  for (const p of pairs) {
    const lk = p.name.toLowerCase();
    if (DROP_PATTERNS.some((re) => re.test(lk))) { dropped.push(p.name); continue; }
    /* accept-encoding 不沿用客户端的（undici 会发 gzip, deflate），统一改成 codex 的值 */
    if (lk === "accept-encoding") { dropped.push(p.name + "(normalized)"); continue; }
    const allowed = mode === "canonical" ? isAllowedHeader(lk) : (isAllowedHeader(lk) || lk.startsWith("x-"));
    if (!allowed) { dropped.push(p.name); continue; }
    if (seen.has(lk)) { dropped.push(p.name + "(dup)"); continue; }
    seen.add(lk);
    out.push(p);
  }
  /* 真 Codex 的发包集合里这几个一定在 */
  if (!getHeader(out, H.originator)) setHeader(out, H.originator, "codex_cli_rs");
  setHeader(out, "accept-encoding", CODEX_ACCEPT_ENCODING);
  return { pairs: out, dropped };
}

/** Responses 允许出现的顶层字段（codex 的 ResponsesApiRequest 结构 + 少量官方通用字段） */
const BODY_ALLOW = new Set([
  "model", "stream", "service_tier", "input", "tools", "tool_choice", "parallel_tool_calls",
  "reasoning", "store", "stream_options", "include", "prompt_cache_key", "prompt_cache_options",
  "text", "client_metadata", "access_programs", "request_country",
  "instructions", "max_output_tokens", "truncation"
]);

/**
 * 上游明确不接受的采样参数（实测："Unsupported parameter: temperature"）。
 * 这些在 Responses 协议里本来就不该出现 —— codex CLI 从不发它们。
 * 与其让上游 400，不如在这里剥掉并在日志里记一笔。
 */
const UPSTREAM_REJECTED = ["temperature", "top_p", "top_k", "logit_bias", "presence_penalty", "frequency_penalty", "stop", "seed", "user", "n"];

/** 只属于 chat/completions 的字段：出现在 Responses 请求里就是"协议转译器"的痕迹 */
const CHAT_ONLY = [
  "messages", "functions", "function_call", "logprobs", "top_logprobs", "n",
  "presence_penalty", "frequency_penalty", "stop", "user", "seed", "response_format",
  "logit_bias", "max_tokens", "max_completion_tokens", "stream_options.include_usage"
];

/**
 * 只做"上游会 400 的东西别发过去"这件事：剥掉采样参数 + 强制 stream=true。
 * chat 转译路径不走完整 normalizeBody（它有自己的形状要求），但这两个必须做。
 */
export function stripUnsupported(body: any): { body: any; changed: string[]; dropped: string[] } {
  const changed: string[] = [];
  const dropped: string[] = [];
  const out = body;
  for (const k of UPSTREAM_REJECTED) {
    if (k in out) { delete out[k]; dropped.push(k); }
  }
  if (out.stream !== true) { out.stream = true; changed.push("stream=true"); }
  return { body: out, changed, dropped };
}

export interface NormalizeBodyResult {
  body: any;
  changed: string[];
  droppedKeys: string[];
}

/**
 * 请求体归一化（codex 形状）：
 *  - 去掉 chat 专有字段（否则上游一眼看出是转译器）
 *  - store 恒 false（codex 从不存响应）
 *  - tool_choice 收敛成合法值，默认 "auto"
 *  - include 必带 reasoning.encrypted_content（codex 每轮都带）
 *  - 有 tools 时 parallel_tool_calls 默认 true
 */
export function normalizeBody(input: any, opts: { mode: "canonical" | "off"; hasReasoning: boolean }): NormalizeBodyResult {
  const changed: string[] = [];
  const droppedKeys: string[] = [];
  const body = structuredClone(input ?? {});
  if (opts.mode === "off") return { body, changed, droppedKeys };

  for (const k of Object.keys(body)) {
    if (!BODY_ALLOW.has(k)) { delete body[k]; droppedKeys.push(k); }
  }
  for (const k of UPSTREAM_REJECTED) {
    if (k in body) { delete body[k]; droppedKeys.push(k); }
  }
  /* 上游只支持流式：非流式请求一律按流式发出去，回来再自己合成 JSON */
  if (body.stream !== true) { body.stream = true; changed.push("stream=true"); }
  for (const pathKey of CHAT_ONLY) {
    if (pathKey.includes(".")) continue;
    if (pathKey in body) { delete body[pathKey]; droppedKeys.push(pathKey); }
  }
  if (body.store !== false) { body.store = false; changed.push("store=false"); }

  if (body.tool_choice === undefined || body.tool_choice === null) { body.tool_choice = "auto"; changed.push("tool_choice=auto"); }
  else if (typeof body.tool_choice === "object" && !body.tool_choice.type) { body.tool_choice = "auto"; changed.push("tool_choice=auto"); }

  if (body.parallel_tool_calls === undefined) { body.parallel_tool_calls = true; changed.push("parallel_tool_calls=true"); }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    /* 只留 function 型工具：Responses 里的 image_generation / web_search 是官方工具，保留 */
    body.tools = body.tools.filter((t: any) => t && (t.type === "function" ? !!t.name : true));
  }

  const include: string[] = Array.isArray(body.include) ? body.include.slice() : [];
  if (!include.includes("reasoning.encrypted_content")) { include.unshift("reasoning.encrypted_content"); changed.push("include+=reasoning.encrypted_content"); }
  body.include = include;

  return { body, changed, droppedKeys };
}

/** 生成 prompt 指纹：用于"同一 prompt 输出 token 骤降"这类降智判定 */
export function promptFingerprint(body: any, model: string): string {
  const input = Array.isArray(body?.input) ? body.input : [];
  const texts: string[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.text === "string") texts.push(item.text);
    for (const c of item.content ?? []) if (typeof c?.text === "string") texts.push(c.text);
  }
  const tools = Array.isArray(body?.tools) ? body.tools.map((t: any) => t?.name ?? t?.type).join(",") : "";
  const seed = model + "|" + tools + "|" + texts.join("\n").slice(0, 2000);
  return crypto.createHash("sha256").update(seed).digest("hex").slice(0, 16);
}
