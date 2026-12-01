#!/usr/bin/env node
/**
 * 打印"我们这台网关现在发出去的指纹长什么样"，并能真的连一次上游看边缘看到了什么。
 *
 *   node tools/fingerprint.mjs                     # 只打印配置里的指纹参数
 *   node tools/fingerprint.mjs --connect           # 连 UPSTREAM_BASE 的主机，看 ALPN/套件/曲线 + /cdn-cgi/trace
 *   node tools/fingerprint.mjs --connect auth.openai.com
 *
 * 注意：ClientHello 的扩展顺序 / GREASE / 会话票据细节由 OpenSSL 决定，脚本只能报告
 * "我们要求了什么"，以及"对端最终选了什么"。要逐字节一致请用 tools/rustls-transport（rustls 出口）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

const args = process.argv.slice(2);
const wantConnect = args.includes("--connect");
const hostArg = args.find((a) => !a.startsWith("--"));

function loadEnv() {
  const file = process.env.CG_ENV_FILE || path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^["']|["']$/g, "").trim();
  }
  return out;
}

const env = { ...loadEnv(), ...process.env };
const { loadConfig } = await import("file:///" + path.join(ROOT, "apps/server/config.ts").replace(/\\/g, "/"));
const cfg = loadConfig(env);

const line = (k, v) => console.log(String(k).padEnd(22) + v);

console.log("== 我们发出去的指纹参数 ==");
line("UPSTREAM_BASE", cfg.upstreamBase);
line("UPSTREAM_PROXY", cfg.upstreamProxy || "direct");
line("user-agent", cfg.fingerprintOriginator + "/" + cfg.fingerprintUaVersion + " (" + cfg.fingerprintOs + "; " + cfg.fingerprintArch + ") " + cfg.fingerprintTerm);
line("originator", cfg.fingerprintOriginator);
line("accept-encoding", "gzip, zstd");
line("ALPN", cfg.transportAlpn);
line("TLS 版本", cfg.tlsMin + " ~ " + cfg.tlsMax);
console.log("-- 套件表（顺序即 ClientHello 顺序）--");
cfg.tlsCiphers.split(":").forEach((s, i) => console.log("  " + (i + 1) + ". " + s));
line("supported_groups", cfg.tlsEcdhCurve);
line("signature_algorithms", cfg.tlsSigalgs || "(OpenSSL 默认)");
line("secureOptions", "NO_RENEGOTIATION | NO_COMPRESSION");

if (wantConnect) {
  const host = hostArg || new URL(cfg.upstreamBase).hostname;
  console.log("\n== 实连 " + host + " ==");
  const { openTlsSocket } = await import("file:///" + path.join(ROOT, "apps/server/net/proxy.ts").replace(/\\/g, "/"));
  let socket;
  try {
    socket = await openTlsSocket(cfg, host, 443);
  } catch (e) {
    console.log("握手失败：" + e.message);
    process.exit(1);
  }
  line("ALPN 协商结果", socket.alpnProtocol || "(未协商)");
  line("协议版本", socket.getProtocol());
  const cipher = socket.getCipher();
  line("套件", cipher ? cipher.name + " (" + cipher.version + ")" : "?");
  const eph: any = socket.getEphemeralKeyInfo?.();
  line("密钥交换组", eph ? eph.type + " " + (eph.name ?? "") + (eph.size ? "/" + eph.size : "") : "?");
  line("会话复用", String((socket as any).isSessionReused?.()));
  socket.destroy();

  try {
    const res = await fetch("https://" + host + "/cdn-cgi/trace", { headers: { "user-agent": cfg.fingerprintOriginator + "/" + cfg.fingerprintUaVersion } });
    const text = await res.text();
    const map = Object.fromEntries(text.trim().split("\n").map((l) => { const i = l.indexOf("="); return [l.slice(0, i), l.slice(i + 1)]; }));
    console.log("\n== 边缘看到的 ==");
    for (const k of ["ip", "loc", "colo", "tls", "http", "kex", "warp", "gateway"]) if (map[k]) line(k, map[k]);
  } catch (e) {
    console.log("trace 拉取失败（可能被网络挡住）：" + e.message);
  }
}

console.log("\n提示：要逐字节对齐 rustls 的 ClientHello（扩展顺序/GREASE/票据），把出口换成 tools/rustls-transport 里的 Rust 边车，");
console.log("     然后把 UPSTREAM_PROXY 指向它即可 —— 那样 TLS 由 rustls 亲自发起。");
