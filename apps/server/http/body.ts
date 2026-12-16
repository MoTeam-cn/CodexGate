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
    req.on("aborted", () => {
      const err: any = new Error("client aborted");
      err.code = "client_aborted";
      finish(err);
    });
  });
}

export interface ClientBodyFailure {
  status: number;
  errorCode: string;
  detail: string;
}

/**
 * 读取请求体失败时，把"客户端自己断开/发太慢"与"网关内部异常"分开。
 * 以前的 v1 兜底把所有异常都记成 502 handler_error + 运行日志 error：
 * 用户取消、Codex 重试/切请求、本地代理断线都会冒出一条"请求处理异常 client aborted"，
 * 看着像网关坏了；其实网关什么都没做错，而且客户端早已不在，也收不到 502。
 */
export function classifyClientBodyError(e: any): ClientBodyFailure | null {
  const code = String(e?.code ?? "");
  const msg = String(e?.message ?? "");
  if (code === "client_aborted" || msg === "client aborted") {
    return {
      status: 499,
      errorCode: "client_aborted",
      detail: "客户端在请求体上传完成前断开（client aborted）；常见于用户取消、客户端重试/切换或本地代理断线"
    };
  }
  if (code === "body_timeout") {
    return {
      status: 408,
      errorCode: "body_timeout",
      detail: "读取请求体超时：客户端建立连接后没有把请求体发完（" + msg + "）"
    };
  }
  if (msg === "request body too large") {
    return { status: 413, errorCode: "body_too_large", detail: "请求体超过上限" };
  }
  return null;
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
