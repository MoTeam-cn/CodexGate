
import net from "node:net";
import { requestBuffer } from "#server/net/request.ts";
import { parseProxyUrl } from "#server/net/proxy.ts";
import type { Config } from "#server/types.ts";

export interface TraceInfo {
  ip: string;
  loc: string;
  colo: string;
  warp: string;
  gateway: string;
  tls: string;
  http: string;
  host: string;
  raw: string;
}

/** 解析 CF 的 key=value 纯文本 trace */
export function parseTrace(text: string, host: string): TraceInfo {
  const map: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i <= 0) continue;
    map[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return {
    ip: map.ip ?? "",
    loc: map.loc ?? "",
    colo: map.colo ?? "",
    warp: map.warp ?? "",
    gateway: map.gateway ?? "",
    tls: map.tls ?? "",
    http: map.http ?? "",
    host,
    raw: text.slice(0, 600)
  };
}

/**
 * 走 Cloudflare 自己的 /cdn-cgi/trace 看出口。
 * 比 ipify 强的三点：① 回显的是即将承载我们请求的同一个边缘；② 带 loc/colo（地区与机房）；
 * ③ 带 warp/gateway 标记 —— 能识别"以为挂了代理其实是 WARP 或直连"。
 */
export async function traceEgress(cfg: Config, viaProxy: boolean): Promise<TraceInfo> {
  const hosts = candidateHosts(cfg);
  /* viaProxy=false 时临时抹掉代理，让 h2/http1 选择跟主链路一致 */
  const cfg2 = viaProxy ? cfg : ({ ...cfg, upstreamProxy: "" } as Config);

  /* 并行打所有候选主机：串行时一个不可达的主机就能拖掉 15s，启动会很慢 */
  const attempts = hosts.map(async (host) => {
    const res = await requestBuffer("https://" + host + "/cdn-cgi/trace", {
      cfg: cfg2,
      timeoutMs: 6000,
      maxBytes: 64 * 1024,
      headers: { "user-agent": cfg.fingerprintOriginator + "/" + cfg.fingerprintUaVersion, accept: "text/plain" }
    });
    if (res.status !== 200) throw new Error(host + " HTTP " + res.status);
    return parseTrace(res.body.toString("utf8"), host);
  });
  try {
    return await Promise.any(attempts);
  } catch (e: any) {
    const errs = (e?.errors ?? []).map((x: any) => x?.message ?? String(x)).filter(Boolean);
    throw new Error("所有 trace 端点都不可达" + (errs.length ? "：" + errs.join("; ") : ""));
  }
}

function candidateHosts(cfg: Config): string[] {
  const out: string[] = [];
  const push = (h: string) => { const v = h.trim(); if (v && !out.includes(v)) out.push(v); };
  try { push(new URL(cfg.upstreamBase).hostname); } catch { /* ignore */ }
  for (const h of (cfg.ipCheckUrl || "").split(",")) push(h);
  /* auth.openai.com 通常最通，放前面避免白等 */
  push("auth.openai.com");
  push("chatgpt.com");
  push("api.openai.com");
  return out;
}

export interface NetTestStep {
  name: string;
  ok: boolean;
  ms: number;
  detail: string;
}

export interface NetTestResult {
  ok: boolean;
  proxy: string;
  steps: NetTestStep[];
  proxied: TraceInfo | null;
  direct: TraceInfo | null;
  verdict: string;
}

/** 面板「测试连通性」：先测 TCP，再测代理出口与直连，全程并行、单项 6s 上限 */
export async function testConnectivity(cfg: Config, proxyOverride?: string): Promise<NetTestResult> {
  const proxyRaw = (proxyOverride ?? cfg.upstreamProxy ?? "").trim();
  const cfg2: Config = { ...cfg, upstreamProxy: proxyRaw };
  const proxy = parseProxyUrl(proxyRaw);
  const steps: NetTestStep[] = [];

  if (proxy) {
    const t0 = Date.now();
    const reached = await new Promise<boolean>((resolve) => {
      const sock = net.connect({ host: proxy.host, port: proxy.port });
      const done = (ok: boolean) => { try { sock.destroy(); } catch { /* ignore */ } resolve(ok); };
      sock.setTimeout(2500, () => done(false));
      sock.once("connect", () => done(true));
      sock.once("error", () => done(false));
    });
    steps.push({
      name: "代理端口 " + proxy.host + ":" + proxy.port,
      ok: reached, ms: Date.now() - t0,
      detail: reached ? "可以连接" : "连不上（代理没开？端口写错？）"
    });
    if (!reached) {
      return { ok: false, proxy: proxyRaw, steps, proxied: null, direct: null, verdict: "代理端口不通，先确认代理软件在跑并允许这台机器访问" };
    }
  } else {
    steps.push({ name: "代理", ok: true, ms: 0, detail: "未配置，直连" });
  }

  const [proxiedRes, directRes] = await Promise.allSettled([
    proxy ? traceEgress(cfg2, true) : Promise.reject(new Error("未配置代理")),
    traceEgress({ ...cfg2, upstreamProxy: "" } as Config, false)
  ]);

  const proxied = proxiedRes.status === "fulfilled" ? proxiedRes.value : null;
  const direct = directRes.status === "fulfilled" ? directRes.value : null;

  steps.push({
    name: "代理出口 trace", ok: !!proxied, ms: 0,
    detail: proxied ? proxied.ip + " · " + proxied.loc + "/" + proxied.colo + " · " + proxied.tls
      : (proxiedRes.status === "rejected" ? String((proxiedRes.reason as any)?.message ?? proxiedRes.reason).slice(0, 160) : "无")
  });
  steps.push({
    name: "直连 trace", ok: !!direct, ms: 0,
    detail: direct ? direct.ip + " · " + direct.loc + "/" + direct.colo : (directRes.status === "rejected" ? String((directRes.reason as any)?.message ?? directRes.reason).slice(0, 160) : "无")
  });

  let verdict = "正常";
  if (proxy) {
    if (!proxied) verdict = "代理连上了但 HTTPS 出不去，检查代理规则/订阅是否可用";
    else if (direct && proxied.ip === direct.ip) verdict = "代理没生效：出口 IP 和直连一样（常见原因是用 socks5 本地解析 + 代理按 IP 分流，改用 socks5h 或 http 代理）";
    else if (cfg.egressBlockLoc.includes(proxied.loc)) verdict = "代理出口地区 " + proxied.loc + " 在告警名单内（" + cfg.egressBlockLoc.join("/") + "）";
    else verdict = "通过：出口 " + proxied.ip + "（" + proxied.loc + "/" + proxied.colo + "）";
  } else if (direct && cfg.egressBlockLoc.includes(direct.loc)) {
    verdict = "直连出口地区 " + direct.loc + " 受限，OAuth/API 大概率 403，建议配置代理";
  }

  return { ok: steps.every((s) => s.ok) && (proxy ? !!proxied && (!direct || proxied.ip !== direct.ip) : true), proxy: proxyRaw, steps, proxied, direct, verdict };
}

export interface EgressReport {
  ok: boolean;
  proxy: string;
  direct: TraceInfo | null;
  proxied: TraceInfo | null;
  warnings: string[];
  message: string;
}

/**
 * 判定：
 *   · 直连 IP == 代理 IP → 代理没生效
 *   · 代理出口 loc 在黑名单 → 该地区会被 CF/OpenAI 直接风控
 *   · warp=on / gateway=on ≠ off → 链路里混了 WARP / 云端网关，"代理"是假的
 */
export async function checkEgress(cfg: Config): Promise<EgressReport> {
  const proxy = parseProxyUrl(cfg.upstreamProxy);
  if (!proxy) {
    let direct: TraceInfo | null = null;
    const warnings: string[] = [];
    try {
      direct = await traceEgress(cfg, false);
      if (cfg.egressBlockLoc.includes(direct.loc)) warnings.push("直连出口地区 " + direct.loc + " 在告警名单内（" + cfg.egressBlockLoc.join("/") + "）");
    } catch (e: any) {
      warnings.push("直连 trace 失败：" + e.message);
    }
    return {
      ok: warnings.length === 0, proxy: "direct", direct, proxied: null, warnings,
      message: direct ? "直连出口 " + direct.ip + " loc=" + direct.loc + " colo=" + direct.colo : warnings.join("；")
    };
  }

  const warnings: string[] = [];
  let direct: TraceInfo | null = null;
  let proxied: TraceInfo | null = null;
  try { direct = await traceEgress(cfg, false); } catch (e: any) { warnings.push("直连 trace 失败（可忽略）：" + e.message); }
  try { proxied = await traceEgress(cfg, true); } catch (e: any) { warnings.push("代理 trace 失败：" + e.message); }

  if (direct && proxied && direct.ip === proxied.ip) warnings.push("代理未生效：直连与代理出口 IP 相同（" + proxied.ip + "）");
  if (proxied) {
    if (cfg.egressBlockLoc.includes(proxied.loc)) warnings.push("代理出口地区 " + proxied.loc + " 在告警名单内（" + cfg.egressBlockLoc.join("/") + "）");
    if (proxied.warp && proxied.warp !== "off") warnings.push("出口经过 Cloudflare WARP（warp=" + proxied.warp + "），不是真独享出口");
    if (proxied.gateway && proxied.gateway !== "off") warnings.push("出口经过 Cloudflare Gateway（gateway=" + proxied.gateway + "）");
  }

  const message = proxied
    ? "代理出口 " + proxied.ip + " loc=" + proxied.loc + " colo=" + proxied.colo + " tls=" + proxied.tls +
      (direct ? " | 直连 " + direct.ip + " loc=" + direct.loc : "")
    : warnings.join("；");
  return { ok: warnings.length === 0, proxy: proxy.protocol + "://" + proxy.host + ":" + proxy.port, direct, proxied, warnings, message };
}
