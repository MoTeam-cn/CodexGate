import { randomBytes } from "node:crypto";
import { deriveHex } from "#server/utils.ts";

/** 请求 ID：req_ + 26 位 base64url（沿用 ClaudeGate 的形状，便于两端日志对齐） */
export function newRequestId(): string {
  const b = randomBytes(20).toString("base64url");
  return "req_" + b.slice(0, 26);
}

/** 会话键：优先 thread-id，其次 session-id，再其次 prompt_cache_key */
export function sessionKeyOf(input: {
  threadId?: string;
  sessionId?: string;
  promptCacheKey?: string;
  apiKeyId: number;
}): { key: string; kind: string } {
  if (input.threadId) return { key: "t:" + input.apiKeyId + ":" + input.threadId, kind: "thread" };
  if (input.sessionId) return { key: "s:" + input.apiKeyId + ":" + input.sessionId, kind: "session" };
  if (input.promptCacheKey) return { key: "p:" + input.apiKeyId + ":" + input.promptCacheKey, kind: "prompt_cache" };
  return { key: "", kind: "none" };
}

export { deriveHex };
