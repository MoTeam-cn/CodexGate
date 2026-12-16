import type { IncomingMessage } from "node:http";
import { decodeStream, readDecoded } from "#server/upstream/decode.ts";
import { isContentDelta } from "#server/ttft.ts";
import { StringDecoder } from "node:string_decoder";

/**
 * 把 Responses 的 SSE 流聚合成一份完整响应。
 *
 * 上游只做流式（非流式会被 400 "Stream must be set to true"），
 * 但客户端可能就要一个 JSON —— 那就自己拼：
 *   优先用 response.completed / response.incomplete 里的整份 response 对象，
 *   拿不到就按事件流自己组装（output_item.done 收集条目）。
 */
export interface CollectedResponse {
  response: any | null;
  /** complete / incomplete / failed 三个终态之一 */
  terminal: string;
  events: number;
  text: string;
  error: string | null;
}

function parseFrames(chunk: string, out: Array<{ event: string; data: any }>): string {
  /* 返回未消费的尾巴（跨块的事件留到下次） */
  let rest = chunk;
  let idx = rest.indexOf("\n\n");
  while (idx >= 0) {
    const block = rest.slice(0, idx);
    rest = rest.slice(idx + 2);
    idx = rest.indexOf("\n\n");
    let event = "";
    const datas: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) datas.push(line.slice(5).replace(/^ /, ""));
    }
    if (!datas.length) continue;
    try {
      const json = JSON.parse(datas.join("\n"));
      out.push({ event: event || String(json?.type ?? ""), data: json });
    } catch {
      /* ignore malformed frame */
    }
  }
  return rest;
}

export function buildResponseFromEvents(events: Array<{ event: string; data: any }>): CollectedResponse {
  let final: any = null;
  let terminal = "";
  let error: string | null = null;
  const items: any[] = [];
  let text = "";
  let model = "";
  let id = "";
  let createdAt = 0;

  for (const { event, data } of events) {
    const type = event || String(data?.type ?? "");
    if (type === "response.created" && data?.response) {
      id = String(data.response.id ?? id);
      model = String(data.response.model ?? model);
      createdAt = Number(data.response.created_at ?? createdAt) || 0;
    }
    if (type === "response.output_item.done" && data?.item) items.push(data.item);
    if (type === "response.output_text.delta" && typeof data?.delta === "string") text += data.delta;
    if (type === "response.completed" || type === "response.incomplete") {
      /* 统一成短终态，调用方不用关心事件全名 */
      terminal = type === "response.completed" ? "completed" : "incomplete";
      if (data?.response) final = data.response;
    }
    if (type === "response.failed" || type === "error") {
      terminal = "failed";
      error = String(data?.response?.error?.message ?? data?.error?.message ?? data?.message ?? "上游返回失败事件");
    }
  }

  if (!final) {
    if (terminal === "failed" || (!terminal && !items.length && !text)) return { response: null, terminal: terminal || "failed", events: events.length, text, error: error ?? "上游没有给出完整响应" };
    /* 兜底：自己拼一份最小可用的对象 */
    final = {
      id: id || "resp_cgw",
      object: "response",
      created_at: createdAt || Math.floor(Date.now() / 1000),
      model,
      status: terminal === "incomplete" ? "incomplete" : "completed",
      output: items.length ? items : [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }]
    };
  }
  return { response: final, terminal: terminal || "completed", events: events.length, text, error };
}

/** 读完整个 SSE 流并聚合（调用方负责处理错误/socket 生命周期） */
export async function collectResponseSse(
  stream: IncomingMessage,
  headers: Record<string, any>,
  maxBytes = 32 * 1024 * 1024,
  /** 第一个"内容增量"到达时回调一次（给 TTFT 计时用；聚合模式本身不往客户端吐字） */
  onFirstContent?: () => void,
  /** 上游空闲多久算超时（毫秒）；0 表示不限。默认 120s，覆盖读头的场景 */
  idleTimeoutMs = 120000
): Promise<CollectedResponse> {
  const decoded = decodeStream(stream, headers as any);
  if (onFirstContent) {
    /* 首字判定用增量解码：分片可能把中文字符切开，逐块 toString 会误判 */
    const ttftDecoder = new StringDecoder("utf8");
    let ttftBuf = "";
    let fired = false;
    decoded.on("data", (chunk: Buffer) => {
      if (fired) return;
      ttftBuf += ttftDecoder.write(chunk);
      if (isContentDelta(ttftBuf)) {
        fired = true;
        onFirstContent();
      }
      if (ttftBuf.length > 65536) ttftBuf = ttftBuf.slice(-32768);
    });
  }
  const buf = await readDecoded(decoded, headers as any, maxBytes, idleTimeoutMs);
  const events: Array<{ event: string; data: any }> = [];
  parseFrames(buf.toString("utf8"), events);
  return buildResponseFromEvents(events);
}
