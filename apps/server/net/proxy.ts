import net from "node:net";
import tls from "node:tls";
import https from "node:https";
import crypto from "node:crypto";
import type { Socket } from "node:net";
import type { Config } from "#server/types.ts";
import { stripSlash } from "#server/utils.ts";

export interface ProxySpec {
  protocol: "http" | "https" | "socks5" | "socks5h";
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export function parseProxyUrl(raw: string): ProxySpec | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  try {
    const u = new URL(s.includes("://") ? s : "http://" + s);
    const proto = u.protocol.replace(":", "").toLowerCase();
    const protocol = (proto === "socks5" || proto === "socks5h" || proto === "https" ? proto : "http") as ProxySpec["protocol"];
    const port = u.port ? Number(u.port) : protocol === "https" ? 443 : protocol.startsWith("socks") ? 1080 : 8080;
    return {
      protocol, host: u.hostname, port,
      username: u.username ? decodeURIComponent(u.username) : undefined,
      password: u.password ? decodeURIComponent(u.password) : undefined
    };
  } catch {
    return null;
  }
}

interface TlsOpts {
  minVersion: string;
  maxVersion: string;
  ciphers: string;
  alpn: string[];
  /** 显式覆盖 ALPN（回落 HTTP/1.1 时只声明 http/1.1） */
  ecdhCurve: string;
  sigalgs: string;
  /* 关掉重协商与压缩：rustls 从不做这两件事 */
  secureOptions: number;
}

function tlsOptsOf(cfg: Config, alpnOverride?: string[]): TlsOpts {
  return {
    minVersion: cfg.tlsMin,
    maxVersion: cfg.tlsMax,
    ciphers: cfg.tlsCiphers,
    alpn: alpnOf(cfg, alpnOverride),
    ecdhCurve: cfg.tlsEcdhCurve,
    sigalgs: cfg.tlsSigalgs,
    secureOptions: crypto.constants.SSL_OP_NO_RENEGOTIATION | crypto.constants.SSL_OP_NO_COMPRESSION
  };
}

/** 把 TLS 选项铺到 https.Agent / tls.connect 的公共形状（JA 指纹的可控部分都在这里） */
function tlsConnectOptions(o: TlsOpts): Record<string, unknown> {
  const out: Record<string, unknown> = {
    minVersion: o.minVersion,
    maxVersion: o.maxVersion,
    ecdhCurve: o.ecdhCurve,
    secureOptions: o.secureOptions,
    ALPNProtocols: o.alpn
  };
  if (o.ciphers) out.ciphers = o.ciphers;
  if (o.sigalgs) out.sigalgs = o.sigalgs;
  return out;
}

/** 直连 + 代理两种形态共用的 Agent。代理走 CONNECT / SOCKS5 后套 TLS。 */
export interface AgentOptions {
  /** 只对这一个 agent 覆盖 ALPN（回落 http/1.1 时用） */
  alpn?: string[];
}

function alpnOf(cfg: Config, override?: string[]): string[] {
  if (override && override.length) return override;
  if (override && override.length) return override;
  return cfg.transportAlpn.split(",").map((s) => s.trim()).filter(Boolean);
}

export function createUpstreamAgent(cfg: Config, opts?: AgentOptions): https.Agent {
  const tlsOpts = tlsOptsOf(cfg, opts?.alpn);
  const base: https.AgentOptions = {
    keepAlive: true,
    maxSockets: cfg.maxSockets,
    ...(tlsConnectOptions(tlsOpts) as any),
    ALPNProtocols: alpnOf(cfg, opts?.alpn)
  };
  const proxy = parseProxyUrl(cfg.upstreamProxy);
  const agent = new https.Agent(base);
  if (!proxy) return agent;
  /**
   * 注意：https.Agent **不认** 构造参数里的 createConnection（prototype 上的
   * tls.connect 会把它盖掉），必须构造完之后覆盖实例属性。
   * 之前写成构造参数，导致所有 HTTP/1.1 请求都"悄悄直连"、代理形同虚设
   * （症状：配了代理但出口 IP 没变、OAuth 换票照样被地区拦）。
   */
  agent.createConnection = ((options: any, cb: any) => {
    const servername = options.servername || options.host;
    connectVia(proxy, options.host, Number(options.port || 443), tlsOpts, servername)
      .then((socket) => cb(null, socket))
      .catch((err) => cb(err));
  }) as any;
  return agent;
}

/** 一个不经过代理的直连 Agent（出口自检用） */
export function createDirectAgent(cfg: Config, opts?: AgentOptions): https.Agent {
  const tlsOpts = tlsOptsOf(cfg, opts?.alpn);
  return new https.Agent({
    keepAlive: true,
    maxSockets: 4,
    ...(tlsConnectOptions(tlsOpts) as any),
    ALPNProtocols: alpnOf(cfg, opts?.alpn)
  });
}

/**
 * 走代理建立到目标的连接。
 * plaintextOnly = 代理侧已经（用 rustls）把 TLS 结束掉了，我们只在这个明文隧道里说协议，
 * 适用于 tools/rustls-transport 的边车 —— 那样 ClientHello 由 rustls 亲自发出。
 */
async function connectVia(proxy: ProxySpec, host: string, port: number, tlsOpts: TlsOpts, servername?: string, plaintextOnly = false): Promise<Socket> {
  if (proxy.protocol === "socks5" || proxy.protocol === "socks5h") {
    const raw = await socks5Connect(proxy, host, port);
    return plaintextOnly ? raw : tlsUpgrade(raw, tlsOpts, servername || host);
  }
  const raw = await httpConnect(proxy, host, port);
  return plaintextOnly ? raw : tlsUpgrade(raw, tlsOpts, servername || host);
}

function tlsUpgrade(socket: Socket, tlsOpts: TlsOpts, servername: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const s = tls.connect({
      socket,
      servername,
      ...(tlsConnectOptions(tlsOpts) as any),
      rejectUnauthorized: true
    }, () => resolve(s));
    s.once("error", reject);
  });
}

function httpConnect(proxy: ProxySpec, host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const target = host + ":" + port;
    const headers: string[] = ["CONNECT " + target + " HTTP/1.1", "Host: " + target];
    if (proxy.username) {
      const cred = Buffer.from(proxy.username + ":" + (proxy.password ?? "")).toString("base64");
      headers.push("Proxy-Authorization: Basic " + cred);
    }
    headers.push("Proxy-Connection: keep-alive", "", "");

    const connectFn = proxy.protocol === "https" ? tls.connect : net.connect;
    const socket: Socket = (connectFn as any)({ host: proxy.host, port: proxy.port }, () => {
      socket.write(headers.join("\r\n"));
    });

    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) {
        if (buf.length > 16384) { cleanup(); socket.destroy(); reject(new Error("proxy CONNECT header too large")); }
        return;
      }
      const head = buf.slice(0, idx).toString("latin1");
      const statusLine = head.split("\r\n")[0] ?? "";
      const code = Number(statusLine.split(" ")[1] ?? 0);
      socket.removeListener("data", onData);
      /*
       * 必须先 pause 再 unshift 并把 socket 交出去。
       * 代理的 200 响应可能和上游数据粘在同一个 chunk 里（例如 CONNECT 后上游立即发的 HTTP/2 SETTINGS）；
       * 不 pause 时，unshift 回去的数据会在当前 flowing 循环里再次 emit，而这一刻 data 监听已被摘掉 → 数据被丢掉，
       * h2 客户端随后就报 Protocol error（Linux CI 的 h2c 测试就是这么挂的）。消费者（tls.connect / http2.connect）自己会 resume。
       */
      socket.pause();
      if (code !== 200) {
        socket.destroy();
        reject(new Error("proxy CONNECT failed: " + statusLine));
        return;
      }
      const rest = buf.slice(idx + 4);
      if (rest.length) socket.unshift(rest);
      resolve(socket);
    };
    const cleanup = () => socket.removeListener("data", onData);
    socket.on("data", onData);
    socket.once("error", (e) => { cleanup(); reject(e); });
    socket.once("close", () => { cleanup(); reject(new Error("proxy connection closed")); });
  });
}

/** 把 IPv6 文本展开成 16 字节（socks5 ATYP=4 需要原始字节） */
function expandIpv6(host: string): number[] {
  const [head, tail] = host.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = host.includes("::") ? 8 - left.length - right.length : 0;
  const groups = [...left, ...Array(Math.max(0, fill)).fill("0"), ...right];
  const out: number[] = [];
  for (const g of groups) {
    const v = parseInt(g || "0", 16) & 0xffff;
    out.push((v >> 8) & 0xff, v & 0xff);
  }
  return out.slice(0, 16);
}

function socks5Connect(proxy: ProxySpec, host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    let stage: "greet" | "auth" | "connect" | "done" = "greet";
    let buf = Buffer.alloc(0);

    const fail = (msg: string) => { socket.destroy(); reject(new Error(msg)); };

    socket.once("connect", () => {
      const methods = proxy.username ? [0x00, 0x02] : [0x00];
      socket.write(Buffer.from([0x05, methods.length, ...methods]));
    });

    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greet") {
        if (buf.length < 2) return;
        const method = buf[1];
        buf = buf.slice(2);
        if (method === 0x00) { stage = "connect"; sendConnect(); return; }
        if (method === 0x02) {
          stage = "auth";
          const u = Buffer.from(proxy.username ?? "");
          const p = Buffer.from(proxy.password ?? "");
          socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
          return;
        }
        fail("socks5: no acceptable auth method");
        return;
      }
      if (stage === "auth") {
        if (buf.length < 2) return;
        if (buf[1] !== 0x00) { fail("socks5: auth failed"); return; }
        buf = buf.slice(2);
        stage = "connect";
        sendConnect();
        return;
      }
      if (stage === "connect") {
        if (buf.length < 4) return;
        const rep = buf[1];
        const atyp = buf[3];
        let need = 4;
        if (atyp === 0x01) need = 4 + 4 + 2;
        else if (atyp === 0x03) need = 4 + 1 + (buf[4] ?? 0) + 2;
        else if (atyp === 0x04) need = 4 + 16 + 2;
        if (buf.length < need) return;
        if (rep !== 0x00) { fail("socks5: connect rejected code=" + rep); return; }
        const rest = buf.slice(need);
        stage = "done";
        if (rest.length) socket.unshift(rest);
        resolve(socket);
      }
    });

    function sendConnect() {
      /* socks5 与 socks5h 一律按域名发（远程解析）。
         本地解析会变成"按 IP 请求"，而多数代理按 IP 规则分流就直接放直连，
         症状是"配了代理但出口 IP 没变"（实测 v2rayN 就是这样）。
         只有目标本来就是 IP 字面量时才走 ATYP=IP。 */
      const isIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
      const isIpv6 = host.includes(":");
      let req: Buffer;
      if (isIpv4) {
        req = Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x01, ...host.split(".").map((x) => Number(x) & 0xff)]),
          Buffer.from([(port >> 8) & 0xff, port & 0xff])
        ]);
      } else if (isIpv6) {
        const parts = expandIpv6(host);
        req = Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x04, ...parts]),
          Buffer.from([(port >> 8) & 0xff, port & 0xff])
        ]);
      } else {
        const hostBuf = Buffer.from(host);
        req = Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf,
          Buffer.from([(port >> 8) & 0xff, port & 0xff])
        ]);
      }
      socket.write(req);
    }

    socket.once("error", (e) => reject(e));
    socket.setTimeout(8000, () => fail("socks5: timeout"));
  });
}

/** 供 HTTP/2 客户端使用：走同一个代理与同一套 TLS 参数，拿到一个已协商好的 TLS socket */
export async function openTlsSocket(cfg: Config, host: string, port = 443): Promise<any> {
  const tlsOpts = tlsOptsOf(cfg);
  const proxy = parseProxyUrl(cfg.upstreamProxy);
  /* rustls 边车模式：TLS 在代理侧完成，我们拿到的是明文隧道 */
  if (proxy && cfg.proxyTls === "terminated") {
    const plain = await connectVia(proxy, host, port, tlsOpts, host, true);
    return plain;
  }
  if (!proxy) {
    return new Promise((resolve, reject) => {
      const socket = tls.connect({ host, port, servername: host, ...(tlsConnectOptions(tlsOpts) as any), rejectUnauthorized: true }, () => resolve(socket));
      socket.once("error", reject);
    });
  }
  return connectVia(proxy, host, port, tlsOpts, host);
}

export function describeProxy(raw: string): string {
  const p = parseProxyUrl(raw);
  if (!p) return "direct";
  return p.protocol + "://" + p.host + ":" + p.port;
}
