import http from "node:http";
import https from "node:https";
import type { Agent } from "node:https";
import type { Config } from "#server/types.ts";
import { createDirectAgent, createUpstreamAgent } from "#server/net/proxy.ts";
import { H2SetupError, h2Enabled, requestBufferH2 } from "#server/upstream/h2.ts";

export interface SimpleResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export interface RequestOptions {
  /** 传了 cfg 就由它决定走 h2 还是 http/1.1，并自动套代理 */
  cfg?: Config;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  agent?: Agent;
  timeoutMs?: number;
  servername?: string;
  maxBytes?: number;
}

/**
 * 一次性请求（OAuth 换票 / 模型目录 / 用量 / 出口自检），读完整个 body。
 *
 * 关键点：UPSTREAM_ALPN 默认是 "h2,http/1.1"，如果我们用 HTTP/1.1 的客户端去连一个
 * 已经协商成 h2 的连接，收到的会是 HTTP/2 二进制帧，llhttp 会直接抛
 * "Parse Error: Expected HTTP/..."。所以这里必须和 callUpstream 一样优先走 h2，
 * 只有连接阶段失败（H2SetupError）才回落到 http/1.1。
 */
export async function requestBuffer(url: string, opts: RequestOptions = {}): Promise<SimpleResponse> {
  const cfg = opts.cfg;
  const isHttps = url.startsWith("https:");

  if (cfg && isHttps && h2Enabled(cfg)) {
    try {
      return await requestBufferH2(cfg, url, {
        method: opts.method, headers: opts.headers, body: opts.body,
        timeoutMs: opts.timeoutMs, maxBytes: opts.maxBytes
      });
    } catch (e: any) {
      if (!(e instanceof H2SetupError)) throw e;
      /* 连不上 h2 就回落，继续走下面的 http/1.1 */
    }
  }

  /* 回落时只声明 http/1.1，避免再次协商到 h2 */
  const agent = opts.agent ?? (cfg ? (cfg.upstreamProxy ? createUpstreamAgent(cfg, { alpn: ["http/1.1"] }) : createDirectAgent(cfg, { alpn: ["http/1.1"] })) : undefined);

  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = isHttps ? https : http;
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      method: opts.method ?? "GET",
      headers: opts.headers,
      agent: isHttps ? (agent as any) : undefined,
      servername: opts.servername ?? u.hostname
    } as any, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const limit = opts.maxBytes ?? 4 * 1024 * 1024;
      res.on("data", (c: Buffer) => {
        total += c.length;
        if (total > limit) { res.destroy(); reject(new Error("response too large")); return; }
        chunks.push(c);
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers as any, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.setTimeout(opts.timeoutMs ?? 30000, () => req.destroy(new Error("timeout")));
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

export function jsonBody(obj: unknown): string {
  return JSON.stringify(obj);
}
