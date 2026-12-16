/** 历史 reasoning item：与账号/组织绑定的加密思考链 */
export function hasReasoningItems(body: any): boolean {
  const input = Array.isArray(body?.input) ? body.input : [];
  return input.some((it: any) => it && it.type === "reasoning");
}

/** 换号时剔除非当前账号铸造的 reasoning —— 只删 reasoning 项，工具调用/结果保持原样 */
export function stripReasoningItems(body: any): { removed: number } {
  const input = body?.input;
  if (!Array.isArray(input)) return { removed: 0 };
  const before = input.length;
  body.input = input.filter((it: any) => !(it && it.type === "reasoning"));
  return { removed: before - body.input.length };
}

/*
 * 上下文守卫的输入 token 估算，口径对齐 codex 客户端
 * （codex-rs/core/src/context_manager/history.rs 的 estimate_item_token_count）。
 *   - 文本：UTF-8 字节数 / 4（APPROX_BYTES_PER_TOKEN = 4）
 *   - 图片：绝不把 base64 当文本。普通图 ≈ 1,844 tokens（7,373 字节 / 4）；
 *     detail=original 的 base64 图按 32px patch 数计（上限 10,000）；
 *     非 base64 或解不出尺寸时退回 1,844；file_id + original 取 10,000
 *   - reasoning.encrypted_content：按 len × 3/4 − 650 字节再 /4（不数密文原文）
 *   - compaction.encrypted_content：按 len/3 字节再 /4
 *   - 音频：不数 base64。WAV 按时长 × 10 tokens/秒；测不出时长按 20 分钟上限预留
 * 这些常量来自 codex 源码，改动前先对照。
 */
const BYTES_PER_TOKEN = 4;
const DEFAULT_IMAGE_TOKENS = 1844;
const ORIGINAL_PATCH_SIZE = 32;
const MAX_ORIGINAL_PATCHES = 10000;
const AUDIO_TOKENS_PER_SECOND = 10;
const MAX_AUDIO_TOKENS = 20 * 60 * AUDIO_TOKENS_PER_SECOND;
const BASE64_HEAD_BYTES = 256 * 1024;

function bytesToTokens(bytes: number): number {
  return bytes > 0 ? Math.ceil(bytes / BYTES_PER_TOKEN) : 0;
}

function textTokens(text: unknown): number {
  return typeof text === "string" ? bytesToTokens(Buffer.byteLength(text, "utf8")) : 0;
}

/** 取 base64 data URL 的前若干字节（只解前缀：判断图片尺寸/音频头已经够用，不碰整段 base64） */
function base64DataHead(url: string, mime: RegExp, maxBytes: number): Buffer | null {
  if (typeof url !== "string" || !/^data:/i.test(url)) return null;
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  const meta = url.slice(0, comma);
  if (!mime.test(meta) || !/;base64(?:;|$)/i.test(meta)) return null;
  const payload = url.slice(comma + 1);
  const limit = Math.ceil(maxBytes / 3) * 4;
  return Buffer.from(payload.length > limit ? payload.slice(0, limit) : payload, "base64");
}

/** 从图片头读宽高（PNG / JPEG / GIF / WebP）。读不出返回 null，调用方退回默认估算 */
function imageSize(buf: Buffer): { w: number; h: number } | null {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  if (buf.length >= 10) {
    const sig = buf.toString("ascii", 0, 6);
    if (sig === "GIF87a" || sig === "GIF89a") return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      let m = buf[i + 1];
      while (m === 0xff && i + 2 < buf.length) { i++; m = buf[i + 1]; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) return null;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
    return null;
  }
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const fourcc = buf.toString("ascii", 12, 16);
    if (fourcc === "VP8X") {
      return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
    }
    if (fourcc === "VP8L" && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return { w: 1 + (bits & 0x3fff), h: 1 + ((bits >> 14) & 0x3fff) };
    }
    if (fourcc === "VP8 " && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
    }
  }
  return null;
}

function imageReferenceTokens(part: any): number {
  const original = String(part?.detail ?? "").toLowerCase() === "original";
  const raw = part?.image_url;
  const url = typeof raw === "string"
    ? raw
    : typeof raw?.url === "string"
      ? raw.url
      : typeof part?.url === "string" ? part.url : "";
  if (url) {
    if (!original) return DEFAULT_IMAGE_TOKENS;
    const head = base64DataHead(url, /^data:image\//i, BASE64_HEAD_BYTES);
    const size = head ? imageSize(head) : null;
    if (!size || !size.w || !size.h) return DEFAULT_IMAGE_TOKENS;
    const patches = Math.ceil(size.w / ORIGINAL_PATCH_SIZE) * Math.ceil(size.h / ORIGINAL_PATCH_SIZE);
    return Math.max(1, Math.min(patches, MAX_ORIGINAL_PATCHES));
  }
  if (typeof part?.file_id === "string" || typeof part?.fileId === "string") {
    return original ? MAX_ORIGINAL_PATCHES : DEFAULT_IMAGE_TOKENS;
  }
  return 0;
}

/** WAV 时长（秒）：读 RIFF 头的 fmt/data 块，不依赖整段解码 */
function wavSeconds(url: string): number | null {
  const buf = base64DataHead(url, /^data:audio\//i, 64 * 1024);
  if (!buf || buf.length < 44) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;
  let i = 12;
  let byteRate = 0;
  let dataSize = 0;
  while (i + 8 <= buf.length) {
    const id = buf.toString("ascii", i, i + 4);
    const size = buf.readUInt32LE(i + 4);
    if (id === "fmt " && i + 16 <= buf.length) byteRate = buf.readUInt32LE(i + 16);
    if (id === "data") { dataSize = size; break; }
    i += 8 + size + (size & 1);
  }
  if (!byteRate || !dataSize || !Number.isFinite(dataSize)) return null;
  return dataSize / byteRate;
}

function audioReferenceTokens(part: any): number {
  const raw = part?.audio_url;
  const url = typeof raw === "string" ? raw : typeof part?.url === "string" ? part.url : "";
  if (!url) return typeof part?.file_id === "string" || typeof part?.fileId === "string" ? MAX_AUDIO_TOKENS : 0;
  const sec = wavSeconds(url);
  if (sec == null) return MAX_AUDIO_TOKENS;
  return Math.min(MAX_AUDIO_TOKENS, Math.ceil(sec * AUDIO_TOKENS_PER_SECOND));
}

function reasoningTokens(item: any): number {
  const enc = item?.encrypted_content;
  if (typeof enc !== "string" || !enc) return 0;
  const visibleBytes = Math.max(0, Math.floor((enc.length * 3) / 4) - 650);
  return bytesToTokens(visibleBytes);
}

function compactionTokens(item: any): number {
  const enc = item?.encrypted_content;
  if (typeof enc !== "string" || !enc) return 0;
  return bytesToTokens(Math.ceil(enc.length / 3));
}

/** 未知类型兜底：结构化跳过 data URL / 图片 / 音频 / 密文，绝不把 base64 当文本 */
function walkUnknown(v: any): number {
  if (typeof v === "string") return /^data:/i.test(v) ? 0 : textTokens(v);
  if (Array.isArray(v)) {
    let total = 0;
    for (const x of v) total += walkUnknown(x);
    return total;
  }
  if (v && typeof v === "object") {
    if (v.type === "input_image" || v.type === "image_url") return imageReferenceTokens(v);
    if (v.type === "input_audio") return audioReferenceTokens(v);
    if (v.type === "reasoning") return reasoningTokens(v);
    if (v.type === "compaction" || v.type === "context_compaction") return compactionTokens(v);
    if (v.type === "encrypted_content") return reasoningTokens(v);
    let total = 0;
    for (const [k, x] of Object.entries(v)) {
      if (k === "image_url" || k === "audio_url" || k === "file_data") continue;
      total += walkUnknown(x);
    }
    return total;
  }
  return 0;
}

/** 消息 content 或工具 output 数组里的一项 */
function partTokens(part: any): number {
  if (typeof part === "string") return textTokens(part);
  if (!part || typeof part !== "object") return 0;
  switch (part.type) {
    case "input_text":
    case "output_text":
    case "text":
      return textTokens(part.text);
    case "input_image":
    case "image_url":
      return imageReferenceTokens(part);
    case "input_audio":
      return audioReferenceTokens(part);
    case "refusal":
      return textTokens(part.refusal);
    case "input_file":
      return textTokens(part.filename);
    default:
      return walkUnknown(part);
  }
}

function contentTokens(content: any): number {
  if (typeof content === "string") return textTokens(content);
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) total += partTokens(part);
  return total;
}

function outputTokens(output: any): number {
  if (typeof output === "string") return textTokens(output);
  if (Array.isArray(output)) return contentTokens(output);
  if (output && typeof output === "object") return walkUnknown(output);
  return 0;
}

function callTokens(item: any): number {
  return textTokens(typeof item.name === "string" ? item.name : "")
    + textTokens(typeof item.namespace === "string" ? item.namespace : "")
    + textTokens(typeof item.arguments === "string" ? item.arguments : typeof item.input === "string" ? item.input : "");
}

/** 单个 input item 的 model-visible token 估算（对齐 codex estimate_item_token_count） */
function itemTokens(item: any): number {
  if (typeof item === "string") return textTokens(item);
  if (!item || typeof item !== "object") return 0;
  switch (item.type) {
    case "message":
      return contentTokens(item.content);
    case "reasoning":
      return reasoningTokens(item);
    case "compaction":
    case "context_compaction":
      return compactionTokens(item);
    case "function_call":
    case "custom_tool_call":
      return callTokens(item);
    case "function_call_output":
    case "custom_tool_call_output":
      return textTokens(typeof item.call_id === "string" ? item.call_id : "")
        + textTokens(typeof item.name === "string" ? item.name : "")
        + outputTokens(item.output);
    case "local_shell_call":
      return textTokens(JSON.stringify(item.action ?? ""));
    case "web_search_call":
      return item.action ? textTokens(JSON.stringify(item.action)) : 0;
    case "image_generation_call":
      return textTokens(typeof item.revised_prompt === "string" ? item.revised_prompt : "")
        + (item.result ? DEFAULT_IMAGE_TOKENS : 0);
    case "additional_tools":
      return textTokens(JSON.stringify(item.tools ?? []));
    case "tool_search_call":
      return textTokens(JSON.stringify(item.arguments ?? ""));
    case "tool_search_output":
      return textTokens(JSON.stringify(item.tools ?? []));
    default:
      return walkUnknown(item);
  }
}

/** 估算 input 的 token 规模（对齐 codex 口径，用于上下文超限的提前拦截） */
export function estimateInputTokens(body: any): number {
  const input = body?.input;
  if (typeof input === "string") return textTokens(input);
  if (!Array.isArray(input)) return 0;
  let total = 0;
  for (const item of input) total += itemTokens(item);
  return total;
}
