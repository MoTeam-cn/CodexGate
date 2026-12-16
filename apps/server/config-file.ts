import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { Config } from "#server/types.ts";

/**
 * 配置分两类：
 *   hot     —— 面板里改，立刻生效（并写入数据库覆盖层，重启后仍然有效）
 *   restart —— 只能改 config.yaml 然后重启（监听端口、TLS 栈、数据目录这类）
 */
export const HOT_KEYS = [
  "upstreamProxy", "upstreamBase",
  "guardMode", "injectMissing", "headerMode", "fingerprintMode",
  "reasoningConflict", "telemetryInspect",
  "modelValidation", "modelDisabled", "contextGuard", "contextHeadroom",
  "imageModel", "imageModels",
  "updateRepo", "updateApiBase", "updateUseProxy", "updateCacheSec", "selfUseMode",
  "modelAuditMode", "modelAuditAlertPct",
  "bodyNormalize", "egressBlockLoc", "ipCheckMode",
  "probeEnabled", "probeIntervalSec",
  "sessionStickyTtlSec", "upstreamTimeoutMs",
  "tokenAutoRefresh", "tokenRefreshIntervalSec", "tokenRefreshLeadSec", "streamPolicy"
] as const;

export const RESTART_KEYS = [
  "port", "host", "publicUrl", "dataDir", "panelPath", "adminToken",
  "oauthCallbackPort", "logLevel", "secret",
  "transportAlpn", "tlsMin", "tlsMax", "tlsCiphers", "tlsEcdhCurve", "tlsSigalgs", "proxyTls",
  "maxSockets", "sseIdleTimeoutMs", "imageTimeoutMs", "maxBodyBytes",
  "fingerprintOriginator", "fingerprintUaVersion", "fingerprintOs", "fingerprintArch", "fingerprintTerm", "guardRequire",
  "engineSignals", "ipCheckUrl",
  "usagePollSec"
] as const;

export type HotKey = typeof HOT_KEYS[number];

/** yaml 字段 → 内部 env 名（config.ts 仍然认 env，方便复用与向后兼容） */
const KEY_TO_ENV: Record<string, string> = {
  port: "PORT", host: "HOST", publicUrl: "PUBLIC_URL", dataDir: "DATA_DIR", panelPath: "PANEL_PATH", adminToken: "ADMIN_TOKEN", secret: "SECRET",
  upstreamBase: "UPSTREAM_BASE", upstreamProxy: "UPSTREAM_PROXY", transportAlpn: "UPSTREAM_ALPN",
  tlsMin: "TLS_MIN", tlsMax: "TLS_MAX", tlsCiphers: "TLS_CIPHERS", tlsEcdhCurve: "TLS_ECDH_CURVE",
  tlsSigalgs: "TLS_SIGALGS", proxyTls: "UPSTREAM_PROXY_TLS",
  bodyNormalize: "BODY_NORMALIZE", egressBlockLoc: "EGRESS_BLOCK_LOC", ipCheckMode: "IP_CHECK", ipCheckUrl: "IP_CHECK_URL",
  maxSockets: "UPSTREAM_MAX_SOCKETS", upstreamTimeoutMs: "UPSTREAM_TIMEOUT_MS",
  sseIdleTimeoutMs: "SSE_IDLE_TIMEOUT_MS", imageTimeoutMs: "IMAGE_TIMEOUT_MS", maxBodyBytes: "MAX_BODY_BYTES",
  guardMode: "GUARD_MODE", guardRequire: "GUARD_REQUIRE", injectMissing: "INJECT_MISSING", headerMode: "HEADER_MODE",
  fingerprintOriginator: "FINGERPRINT_ORIGINATOR", fingerprintUaVersion: "FINGERPRINT_UA_VERSION",
  fingerprintOs: "FINGERPRINT_OS", fingerprintArch: "FINGERPRINT_ARCH", fingerprintTerm: "FINGERPRINT_TERM",
  fingerprintMode: "CODEX_FINGERPRINT_MODE", sessionStickyTtlSec: "SESSION_STICKY_TTL_SEC",
  reasoningConflict: "REASONING_CONFLICT", telemetryInspect: "TELEMETRY_INSPECT",
  modelValidation: "MODEL_VALIDATION", modelDisabled: "MODEL_DISABLED",
  contextGuard: "CONTEXT_GUARD", contextHeadroom: "CONTEXT_HEADROOM",
  imageModel: "IMAGE_MODEL", imageModels: "IMAGE_MODELS",
  updateRepo: "UPDATE_REPO", updateApiBase: "UPDATE_API_BASE",
  updateUseProxy: "UPDATE_USE_PROXY", updateCacheSec: "UPDATE_CACHE_SEC",
  tokenAutoRefresh: "TOKEN_AUTO_REFRESH", tokenRefreshIntervalSec: "TOKEN_REFRESH_INTERVAL_SEC",
  streamPolicy: "STREAM_POLICY", selfUseMode: "SELF_USE_MODE",
  tokenRefreshLeadSec: "TOKEN_REFRESH_LEAD_SEC",
  modelAuditMode: "MODEL_AUDIT_MODE", modelAuditAlertPct: "MODEL_AUDIT_ALERT_PCT",
  engineSignals: "ENGINE_FINGERPRINT_SIGNALS", probeEnabled: "PROBE_ENABLED", probeIntervalSec: "PROBE_INTERVAL_SEC",
  tokenAutoRefresh: "TOKEN_AUTO_REFRESH", tokenRefreshIntervalSec: "TOKEN_REFRESH_INTERVAL_SEC",
  tokenRefreshLeadSec: "TOKEN_REFRESH_LEAD_SEC", usagePollSec: "USAGE_POLL_SEC",
  oauthCallbackPort: "OAUTH_CALLBACK_PORT", logLevel: "LOG_LEVEL"
};

export function isHotKey(key: string): key is HotKey {
  return (HOT_KEYS as readonly string[]).includes(key);
}

export function configFilePath(env: Record<string, string | undefined>): string {
  const explicit = String(env.CG_CONFIG ?? "").trim();
  if (explicit) return path.resolve(explicit);
  return path.resolve(process.cwd(), "config.yaml");
}

function flatten(doc: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!doc || typeof doc !== "object") return out;
  for (const section of ["hot", "restart"]) {
    const s = doc[section];
    if (s && typeof s === "object") for (const [k, v] of Object.entries(s)) out[k] = v;
  }
  /* 顶层扁平写法也接受（不在 hot/restart 里的键按类别自动归类） */
  for (const [k, v] of Object.entries(doc)) {
    if (k === "hot" || k === "restart") continue;
    if (!(k in out)) out[k] = v;
  }
  return out;
}

export interface LoadedConfigFile {
  exists: boolean;
  path: string;
  values: Record<string, unknown>;
  env: Record<string, string>;
  error: string | null;
}

function toEnvValue(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) {
    if (v.length && typeof v[0] === "object") return JSON.stringify(v);
    return v.map((x) => String(x)).join(",");
  }
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** 读 config.yaml → env 形式。文件不存在或解析失败都返回 exists=false，不阻塞启动 */
export function loadConfigFile(file: string): LoadedConfigFile {
  const empty: LoadedConfigFile = { exists: false, path: file, values: {}, env: {}, error: null };
  if (!fs.existsSync(file)) return empty;
  try {
    const doc = YAML.parse(fs.readFileSync(file, "utf8"));
    const values = flatten(doc);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(values)) {
      const envKey = KEY_TO_ENV[k];
      if (envKey) env[envKey] = toEnvValue(v);
    }
    return { exists: true, path: file, values, env, error: null };
  } catch (e: any) {
    return { ...empty, exists: true, error: e.message };
  }
}

/** 首次启动生成带注释的 config.yaml（不改动已有文件） */
export function ensureConfigFile(file: string, cfg: Config): boolean {
  if (fs.existsSync(file)) return false;
  const text = `# CodexGate 配置
#
# 分两类：
#   hot      —— 面板「设置」里可以直接改，保存后立即生效（也会落库，重启仍生效）
#   restart  —— 必须改这个文件然后重启进程
#
# 面板改过的 hot 值写在数据库里，优先级高于本文件；把对应项删掉即可回到文件里的值。

hot:
  # 出站代理，支持 http:// / https:// / socks5:// / socks5h://
  # 注意：socks5 走「域名直连代理解析」（等同 socks5h 语义），避免本地 DNS 泄漏
  upstreamProxy: ""
  upstreamBase: "${cfg.upstreamBase}"
  guardMode: "${cfg.guardMode}"              # strict | lenient | off
  headerMode: "${cfg.headerMode}"            # canonical | union | off
  bodyNormalize: "${cfg.bodyNormalize}"      # canonical | off
  fingerprintMode: "${cfg.fingerprintMode}"  # off | device | session | full
  reasoningConflict: "${cfg.reasoningConflict}"  # strict | strip | off
  telemetryInspect: "${cfg.telemetryInspect}"    # block | strip | log | off
  injectMissing: ${cfg.injectMissing}
  modelValidation: "${cfg.modelValidation}"      # strict | off
  contextGuard: "${cfg.contextGuard}"            # block | log | off
  contextHeadroom: ${cfg.contextHeadroom}
  imageModel: "${cfg.imageModel}"
  imageModels: "${cfg.imageModels.join(",")}"
  updateRepo: "${cfg.updateRepo}"
  updateApiBase: "${cfg.updateApiBase}"
  updateUseProxy: ${cfg.updateUseProxy}
  updateCacheSec: ${cfg.updateCacheSec}
  tokenAutoRefresh: ${cfg.tokenAutoRefresh}
  tokenRefreshIntervalSec: ${cfg.tokenRefreshIntervalSec}
  tokenRefreshLeadSec: ${cfg.tokenRefreshLeadSec}
  streamPolicy: "${cfg.streamPolicy}"
  selfUseMode: ${cfg.selfUseMode}
  modelAuditMode: "${cfg.modelAuditMode}"        # log | block | off
  modelAuditAlertPct: ${cfg.modelAuditAlertPct}
  egressBlockLoc: [${cfg.egressBlockLoc.map((x) => '"' + x + '"').join(", ")}]
  ipCheckMode: "${cfg.ipCheckMode}"              # off | warn | block
  probeEnabled: ${cfg.probeEnabled}
  probeIntervalSec: ${cfg.probeIntervalSec}
  sessionStickyTtlSec: ${cfg.sessionStickyTtlSec}
  upstreamTimeoutMs: ${cfg.upstreamTimeoutMs}

restart:
  port: ${cfg.port}
  host: "${cfg.host}"
  publicUrl: "${cfg.publicUrl}"
  dataDir: "${cfg.dataDir.replace(/\\/g, "/")}"
  panelPath: "${cfg.panelPath}"
  adminToken: ""                             # 留空 = 首次启动自动生成并打印一次
  oauthCallbackPort: ${cfg.oauthCallbackPort}
  logLevel: "${cfg.logLevel}"
  # 传输层指纹（改这些必须重启）
  transportAlpn: "${cfg.transportAlpn}"
  tlsMin: "${cfg.tlsMin}"
  tlsMax: "${cfg.tlsMax}"
  tlsCiphers: ""                             # 留空 = 内置 rustls 顺序；default = Node 默认
  tlsEcdhCurve: "${cfg.tlsEcdhCurve}"
  tlsSigalgs: ""                             # 留空 = 内置 rustls 签名算法顺序
  proxyTls: "${cfg.proxyTls}"                # off | terminated（rustls 边车）
  maxSockets: ${cfg.maxSockets}
  sseIdleTimeoutMs: ${cfg.sseIdleTimeoutMs}
  imageTimeoutMs: ${cfg.imageTimeoutMs}
  maxBodyBytes: ${cfg.maxBodyBytes}
  fingerprintOriginator: "${cfg.fingerprintOriginator}"
  fingerprintUaVersion: "${cfg.fingerprintUaVersion}"
  fingerprintOs: "${cfg.fingerprintOs}"
  fingerprintArch: "${cfg.fingerprintArch}"
  fingerprintTerm: "${cfg.fingerprintTerm}"
  guardRequire: [user-agent, originator]
  tokenAutoRefresh: ${cfg.tokenAutoRefresh}
  tokenRefreshIntervalSec: ${cfg.tokenRefreshIntervalSec}
  tokenRefreshLeadSec: ${cfg.tokenRefreshLeadSec}
  usagePollSec: ${cfg.usagePollSec}
`;
  fs.writeFileSync(file, text);
  return true;
}

/** 把 hot 值回写进配置文件（尽力而为：找到同名键就替换整行，保留注释） */
export function writeHotValueToFile(file: string, key: string, value: unknown): boolean {
  if (!fs.existsSync(file)) return false;
  try {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    /* JSON 是 YAML 的子集：用它序列化字符串/数组，换行、引号、反斜杠都能正确转义，避免写坏配置文件 */
    const literal = value === null || value === undefined ? "null"
      : typeof value === "string" || typeof value === "number" || typeof value === "boolean" || Array.isArray(value)
        ? JSON.stringify(value)
        : String(value);
    const re = new RegExp("^(\\s*)" + key + "\\s*:.*$");
    let inHot = false;
    let replaced = false;
    for (let i = 0; i < lines.length; i++) {
      if (/^[A-Za-z_]/.test(lines[i])) inHot = /^hot\s*:/.test(lines[i]);
      if (!inHot) continue;
      const m = re.exec(lines[i]);
      if (m) { lines[i] = m[1] + key + ": " + literal; replaced = true; break; }
    }
    if (!replaced) return false;
    fs.writeFileSync(file, lines.join("\n"));
    return true;
  } catch {
    return false;
  }
}

/** 面板上的值类型收敛（避免 "false" 当真值、"0.1" 当字符串） */
export function coerceValue(current: unknown, raw: unknown): unknown {
  if (Array.isArray(current)) {
    if (Array.isArray(raw)) return raw.map((x) => String(x));
    return String(raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (typeof current === "boolean") return raw === true || String(raw).toLowerCase() === "true" || String(raw) === "1";
  if (typeof current === "number") { const n = Number(raw); return Number.isFinite(n) ? n : current; }
  return typeof raw === "string" ? raw.trim() : raw;
}
