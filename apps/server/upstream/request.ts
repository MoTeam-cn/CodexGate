import http from "node:http";
import https from "node:https";
import type { Agent } from "node:https";
import type { IncomingMessage } from "node:http";
import type { Config } from "#server/types.ts";
import { createUpstreamAgent } from "#server/net/proxy.ts";
import { callUpstreamH2, h2Enabled, H2SetupError } from "#server/upstream/h2.ts";

export interface UpstreamCall {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  stream: IncomingMessage;
  agent: Agent;
}

const agentCache = new WeakMap<Config, Agent>();

export function upstreamAgent(cfg: Config): Agent {
  let a = agentCache.get(cfg);
  if (!a) { a = createUpstreamAgent(cfg); agentCache.set(cfg, a); }
  return a;
}

export async function callUpstream(
  cfg: Config,
  url: string,
  opts: { method?: string; headers: Record<string, string>; body?: Buffer; timeoutMs?: number }
): Promise<UpstreamCall> {
  const parsed = new URL(url);
  /* ALPN 首选 h2 时走 HTTP/2（与 reqwest 默认一致）；连接阶段失败再回落 HTTP/1.1 */
  if (parsed.protocol === "https:" && h2Enabled(cfg)) {
    try {
      return (await callUpstreamH2(cfg, url, opts)) as unknown as UpstreamCall;
    } catch (e: any) {
      if (!(e instanceof H2SetupError)) throw e;
    }
  }
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const agent = upstreamAgent(cfg);
    const isHttps = u.protocol === "https:";
    const lib = isHttps ? https : http;
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      method: opts.method ?? "POST",
      headers: opts.headers,
      agent: isHttps ? agent : undefined,
      servername: u.hostname
    } as any, (res: IncomingMessage) => {
      resolve({ status: res.statusCode ?? 0, headers: res.headers as any, stream: res, agent });
    });
    req.on("error", reject);
    req.setTimeout(opts.timeoutMs ?? cfg.upstreamTimeoutMs, () => {
      req.destroy(new Error("upstream timeout"));
    });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/** 把上游响应体读成 Buffer（限制大小，错误体一般很小） */
export function readBody(stream: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    stream.on("data", (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) { stream.destroy(); reject(new Error("upstream body too large")); return; }
      chunks.push(c);
    });
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}
