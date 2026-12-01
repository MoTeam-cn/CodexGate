import type { ServerResponse } from "node:http";

export function sendJson(res: ServerResponse, status: number, obj: unknown, extraHeaders: Record<string, string> = {}): void {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.length),
    "cache-control": "no-store",
    ...extraHeaders
  });
  res.end(body);
}

export interface OpenAIErrorInput {
  message: string;
  type?: string;
  code?: string;
  param?: string | null;
  requestId?: string;
  status?: number;
}

/** OpenAI 风格错误信封（Responses 与 chat 通用） */
export function sendError(res: ServerResponse, input: OpenAIErrorInput): void {
  const status = input.status ?? 400;
  const body = {
    error: {
      message: input.message,
      type: input.type ?? "invalid_request_error",
      code: input.code ?? null,
      param: input.param ?? null,
      request_id: input.requestId ?? null
    },
    request_id: input.requestId ?? null
  };
  sendJson(res, status, body, input.requestId ? { "x-request-id": input.requestId } : {});
}

export function sendText(res: ServerResponse, status: number, text: string, contentType = "text/plain; charset=utf-8"): void {
  const body = Buffer.from(text);
  res.writeHead(status, { "content-type": contentType, "content-length": String(body.length), "cache-control": "no-store" });
  res.end(body);
}

export function setUpstreamHeaders(res: ServerResponse, upstream: Record<string, string | string[] | undefined>, drop: Set<string>): void {
  for (const [k, v] of Object.entries(upstream)) {
    if (v === undefined) continue;
    const lk = k.toLowerCase();
    if (drop.has(lk)) continue;
    if (lk === "content-length" || lk === "transfer-encoding" || lk === "connection") continue;
    try { res.setHeader(k, v as any); } catch { /* 非法头忽略 */ }
  }
  if (!res.getHeader("cache-control")) res.setHeader("cache-control", "no-store");
  if (!res.getHeader("content-type")) res.setHeader("content-type", "application/json; charset=utf-8");
}
