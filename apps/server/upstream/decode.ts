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

export function readDecoded(stream: IncomingMessage, headers: Record<string, string | string[] | undefined>, maxBytes = 2 * 1024 * 1024): Promise<Buffer> {
  const out = decodeStream(stream, headers) as IncomingMessage;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    out.on("data", (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) { out.destroy(); reject(new Error("upstream body too large")); return; }
      chunks.push(c);
    });
    out.on("end", () => resolve(Buffer.concat(chunks)));
    out.on("error", reject);
  });
}
