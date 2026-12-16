import http2 from "node:http2";
import { PassThrough } from "node:stream";
import { openTlsSocket } from "#server/net/proxy.ts";
import type { Config } from "#server/types.ts";

export interface H2Call {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  stream: any;
  agent: null;
}

/** 连接阶段失败（可以安全回落到 HTTP/1.1 重试） */
export class H2SetupError extends Error {}

const sessions = new Map<string, http2.ClientHttp2Session>();

function wantsH2(cfg: Config): boolean {
  const alpn = cfg.transportAlpn.split(",").map((s) => s.trim().toLowerCase());
  return alpn[0] === "h2";
}

export function h2Enabled(cfg: Config): boolean {
  return wantsH2(cfg);
}

async function getSession(cfg: Config, origin: string, host: string, port: number): Promise<http2.ClientHttp2Session> {
  const key = origin + "|" + (cfg.upstreamProxy || "direct");
  const cached = sessions.get(key);
  if (cached && !cached.closed && !cached.destroyed) return cached;
  let socket;
  try {
    socket = await openTlsSocket(cfg, host, port);
  } catch (e: any) {
    throw new H2SetupError("TLS 握手失败：" + e.message);
  }
  /* rustls 边车模式：TLS 由边车完成，ALPN 是它协商的，我们在这个明文隧道里直接说 h2c */
  if (cfg.proxyTls !== "terminated") {
    const negotiated = (socket as any).alpnProtocol;
    if (negotiated !== "h2") {
      socket.destroy();
      throw new H2SetupError("上游没有协商到 h2（ALPN=" + (negotiated || "none") + "）");
    }
  }
  const session = http2.connect(origin, {
    createConnection: () => socket,
    settings: { enablePush: false }
  });
  session.on("error", () => { sessions.delete(key); });
  session.on("close", () => { sessions.delete(key); });
  session.on("goaway", () => { sessions.delete(key); });
  sessions.set(key, session);
  return session;
}

/**
 * HTTP/2 上游（对齐 reqwest 的默认行为：ALPN h2 优先）。
 * 头名必须小写、不能带 connection 之类的 HTTP/1.1 专用头。
 */
export async function callUpstreamH2(cfg: Config, url: string, opts: {
  method?: string;
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs?: number;
}): Promise<H2Call> {
  const u = new URL(url);
  const port = u.port ? Number(u.port) : 443;
  const session = await getSession(cfg, u.origin, u.hostname, port);

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers)) {
    const lk = k.toLowerCase();
    if (lk === "connection" || lk === "keep-alive" || lk === "transfer-encoding" || lk === "host" || lk === "upgrade") continue;
    headers[lk] = String(v);
  }

  const hasBody = opts.body !== undefined;
  /* endStream 默认 true：有 body 时必须显式设 false，否则流已结束、body 写不进去，
     服务端永远等不到请求体 → 一直挂到超时（症状就是"请求被中止"/超时后回落） */
  const req = session.request({ ":method": opts.method ?? "POST", ":path": u.pathname + u.search, ...headers }, { endStream: !hasBody });
  const idleMs = opts.timeoutMs ?? cfg.upstreamTimeoutMs;
  const pt = new PassThrough();
  /*
   * 兜底监听：PassThrough 的 'error' 在没有监听者时会变成未捕获异常，直接崩掉进程。
   * 正常路径上调用方会自己监听；这里只兜住"还没交出去/还没挂上监听"的窗口。
   */
  pt.on("error", () => { /* 调用方或 readDecoded 负责记录错误；这里只防崩溃 */ });
  /* 调用方用 IncomingMessage 风格的 setTimeout，这里给个空实现 */
  (pt as any).setTimeout = (_ms: number, _cb?: () => void) => pt;

  let timer: NodeJS.Timeout | null = null;
  let gotHeaders = false;
  let timeoutReject: (() => void) | null = null;

  /*
   * 0.4.27 线上崩溃教训：响应头还没到就超时时，旧代码直接 pt.destroy(new Error("upstream timeout"))，
   * 但此时 pt 还没 return 给调用方、没有任何 error 监听 → uncaughtException 让整个网关退出。
   * 现在分两种情况：
   *   - 响应头之前超时：reject 成 H2SetupError（上层会回落 HTTP/1.1 重试），不碰 pt 的 error；
   *   - 响应头之后超时：pt 已经交出去，route 的 error/close 监听会接住，可以带错误销毁。
   */
  const armTimer = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      try { req.close(http2.constants.NGHTTP2_CANCEL); } catch { /* ignore */ }
      if (gotHeaders) pt.destroy(new Error("upstream timeout"));
      else timeoutReject?.();
    }, idleMs);
  };

  const responsePromise = new Promise<Record<string, any>>((resolve, reject) => {
    const onReqError = (e: Error) => reject(new H2SetupError("h2 请求失败：" + e.message));
    const onReqAborted = () => reject(new H2SetupError("h2 请求被中止"));
    const onSessionError = (e: Error) => reject(new H2SetupError("h2 会话错误：" + e.message));
    timeoutReject = () => reject(new H2SetupError("upstream timeout"));
    req.once("error", onReqError);
    req.once("aborted", onReqAborted);
    session.once("error", onSessionError);
    req.once("response", (h) => {
      gotHeaders = true;
      /* 拿到响应头后把一次性等待用的监听摘掉：否则每条请求都在 session 上留一个 error 监听，越积越多 */
      req.off("error", onReqError);
      req.off("aborted", onReqAborted);
      session.off("error", onSessionError);
      resolve(h);
    });
  });
  /* 先把请求体送出去，再等响应 */
  if (hasBody) { req.write(opts.body); req.end(); }
  armTimer();
  const responseHeaders = await responsePromise;
  armTimer();

  const outHeaders: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(responseHeaders)) {
    if (k.startsWith(":")) continue;
    outHeaders[k] = v as string | string[];
  }
  const status = Number(responseHeaders[":status"] ?? 0);

  req.on("data", () => armTimer());
  req.on("end", () => { if (timer) clearTimeout(timer); });
  req.on("error", (e: Error) => pt.destroy(e));
  req.pipe(pt);

  return { status, headers: outHeaders, stream: pt, agent: null };
}

/** 一次性的 h2 请求：读完整个 body（OAuth 换票、模型目录、用量查询都用它） */
export async function requestBufferH2(cfg: Config, url: string, opts: {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxBytes?: number;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  const u = new URL(url);
  const port = u.port ? Number(u.port) : 443;
  const session = await getSession(cfg, u.origin, u.hostname, port);

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    const lk = k.toLowerCase();
    if (lk === "connection" || lk === "keep-alive" || lk === "transfer-encoding" || lk === "host") continue;
    headers[lk] = String(v);
  }
  if (opts.body !== undefined && !headers["content-length"]) {
    headers["content-length"] = String(Buffer.byteLength(opts.body));
  }

  const hasBody = opts.body !== undefined;
  const req = session.request({ ":method": opts.method ?? "GET", ":path": u.pathname + u.search, ...headers }, { endStream: !hasBody });
  const idleMs = opts.timeoutMs ?? 30000;
  const timer = setTimeout(() => req.close(http2.constants.NGHTTP2_CANCEL), idleMs);

  try {
    const resPromise = new Promise<Record<string, any>>((resolve, reject) => {
      req.once("response", (h) => resolve(h));
      req.once("error", (e) => reject(new H2SetupError("h2 请求失败：" + e.message)));
      req.once("aborted", () => reject(new H2SetupError("h2 请求被中止")));
    });
    if (hasBody) { req.write(opts.body); req.end(); }
    const resHeaders = await resPromise;
    const status = Number(resHeaders[":status"] ?? 0);
    const outHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(resHeaders)) if (!k.startsWith(":")) outHeaders[k] = v as string | string[];

    const limit = opts.maxBytes ?? 4 * 1024 * 1024;
    const body = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (c: Buffer) => {
        total += c.length;
        if (total > limit) { req.close(http2.constants.NGHTTP2_CANCEL); reject(new Error("response too large")); return; }
        chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
    return { status, headers: outHeaders, body };
  } finally {
    clearTimeout(timer);
  }
}

export function closeH2Sessions(): void {
  for (const s of sessions.values()) {
    try { s.close(); } catch { /* ignore */ }
  }
  sessions.clear();
}
