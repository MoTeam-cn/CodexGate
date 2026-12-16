import type { IncomingMessage } from "node:http";

/**
 * 读客户端请求体。
 *
 * 带空闲超时与 aborted 处理：客户端（或中间层，比如 new-api）发了头却一直不把 body 发完时，
 * 原来的实现会永远等下去 —— 面板上就是"这次请求从来没有响应"。
 */
export function readRaw(req: IncomingMessage, maxBytes: number, idleTimeoutMs = 30000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    let timer: NodeJS.Timeout | null = null;

    const finish = (err: Error | null, buf?: Buffer) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      err ? reject(err) : resolve(buf!);
    };
    const arm = () => {
      if (timer) clearTimeout(timer);
      if (idleTimeoutMs <= 0) return;
      timer = setTimeout(() => {
        const err: any = new Error("request body timeout after " + idleTimeoutMs + "ms");
        err.code = "body_timeout";
        try { req.destroy(); } catch { /* ignore */ }
        finish(err);
      }, idleTimeoutMs);
      (timer as any).unref?.();
    };

    arm();
    req.on("data", (c: Buffer) => {
      arm();
      total += c.length;
      if (total > maxBytes) {
        try { req.destroy(); } catch { /* ignore */ }
        finish(new Error("request body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => finish(null, Buffer.concat(chunks)));
    req.on("error", (e) => finish(e as Error));
    req.on("aborted", () => finish(new Error("client aborted")));
  });
}

export async function readJson<T = any>(req: IncomingMessage, maxBytes: number, idleTimeoutMs = 30000): Promise<T> {
  const raw = await readRaw(req, maxBytes, idleTimeoutMs);
  const text = raw.toString("utf8").trim();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch (e: any) {
    const err = new Error("invalid JSON body: " + e.message);
    (err as any).status = 400;
    throw err;
  }
}

export interface MultipartPart {
  name: string;
  filename?: string;
  contentType?: string;
  data: Buffer;
}

/** 极简 multipart/form-data 解析（够 /v1/images/edits 用，不引依赖） */
export function parseMultipart(body: Buffer, contentType: string): MultipartPart[] {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = (m?.[1] ?? m?.[2] ?? "").trim();
  if (!boundary) throw new Error("multipart boundary missing");
  const delim = Buffer.from("--" + boundary);
  const parts: MultipartPart[] = [];
  let start = body.indexOf(delim);
  if (start < 0) return parts;
  start += delim.length;
  while (start < body.length) {
    if (body.slice(start, start + 2).toString() === "--") break;
    if (body.slice(start, start + 2).toString() === "\r\n") start += 2;
    const next = body.indexOf(delim, start);
    if (next < 0) break;
    const chunk = body.slice(start, next - 2);
    const headerEnd = chunk.indexOf("\r\n\r\n");
    if (headerEnd < 0) { start = next + delim.length; continue; }
    const headerText = chunk.slice(0, headerEnd).toString("utf8");
    const data = chunk.slice(headerEnd + 4);
    const nameMatch = /name="([^"]*)"/i.exec(headerText);
    const fileMatch = /filename="([^"]*)"/i.exec(headerText);
    const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText);
    parts.push({
      name: nameMatch?.[1] ?? "",
      filename: fileMatch?.[1],
      contentType: typeMatch?.[1]?.trim(),
      data
    });
    start = next + delim.length;
  }
  return parts;
}
