import zlib from "node:zlib";
import type { IncomingMessage } from "node:http";

/** 去掉 content-encoding：我们解压了就必须删头，否则下游会二次解压 */
export function decodeStream(stream: IncomingMessage, headers: Record<string, string | string[] | undefined>): IncomingMessage | NodeJS.ReadableStream {
  const enc = String(headers["content-encoding"] ?? "").toLowerCase();
  if (!enc) return stream;
  let out: NodeJS.ReadableStream | null = null;
  if (enc === "gzip" || enc === "x-gzip") out = stream.pipe(zlib.createGunzip());
  else if (enc === "deflate") out = stream.pipe(zlib.createInflate());
  else if (enc === "br") out = stream.pipe(zlib.createBrotliDecompress());
  else if (enc === "zstd" && typeof (zlib as any).createZstdDecompress === "function") out = stream.pipe((zlib as any).createZstdDecompress());
  if (!out) return stream;
  delete headers["content-encoding"];
  delete headers["content-length"];
  return out;
}

/**
 * 把上游响应体读成 Buffer。
 *
 * 必须有空闲超时与"提前关闭"处理：
 *   - 聚合模式（非流式请求）下我们等 SSE 结束，上游发完 response.completed 却不关连接（keep-alive）时，
 *     没有超时就会一直挂到 socket 自己断 —— 客户端看到的就是"一直没有响应"。
 *   - 流已经被别处读完/销毁时，end 不会再触发；只等 end 的 Promise 会永远 pending。
 *     所以 close 时若还没读到 end，按错误收尾（调用方据此回 502 并写日志，而不是静默挂死）。
 */
export function readDecoded(
  stream: IncomingMessage,
  headers: Record<string, string | string[] | undefined>,
  maxBytes = 2 * 1024 * 1024,
  idleTimeoutMs = 120000
): Promise<Buffer> {
  const out = decodeStream(stream, headers) as IncomingMessage;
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
        const err: any = new Error("upstream idle timeout after " + idleTimeoutMs + "ms");
        err.code = "upstream_idle_timeout";
        try { out.destroy(); } catch { /* ignore */ }
        finish(err);
      }, idleTimeoutMs);
      (timer as any).unref?.();
    };

    arm();
    out.on("data", (c: Buffer) => {
      arm();
      total += c.length;
      if (total > maxBytes) {
        try { out.destroy(); } catch { /* ignore */ }
        finish(new Error("upstream body too large"));
        return;
      }
      chunks.push(c);
    });
    out.on("end", () => finish(null, Buffer.concat(chunks)));
    out.on("close", () => finish(new Error("upstream closed before end")));
    out.on("error", (e: Error) => finish(e));
  });
}
