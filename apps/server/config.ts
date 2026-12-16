import path from "node:path";
import { bool, num, stripSlash } from "#server/utils.ts";
import { RUSTLS_CIPHERS, RUSTLS_ECDH_GROUPS, RUSTLS_SIGALGS, RUSTLS_ALPN, CHATGPT_CODEX_BASE_URL, DEFAULT_ENGINE_SIGNALS, DEFAULT_ORIGINATOR, DEFAULT_UA_TERM, DEFAULT_OS, DEFAULT_ARCH, OAUTH_DEFAULT_PORT, CODEX_CLI_VERSION } from "#server/constants.ts";
import type { Config, EngineSignal, GuardMode, HeaderMode, FingerprintMode, ReasoningConflict, ModelAuditMode } from "#server/types.ts";

type Env = Record<string, string | undefined>;

function pick<T extends string>(raw: string | undefined, allowed: readonly T[], def: T): T {
  const v = String(raw ?? "").trim().toLowerCase();
  return (allowed as readonly string[]).includes(v) ? (v as T) : def;
}

function resolveCiphers(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === "") return RUSTLS_CIPHERS;
  const t = raw.trim().toLowerCase();
  if (t === "default" || t === "node" || t === "off") return "";
  return raw;
}

function parseSignals(raw: string | undefined): EngineSignal[] {
  const s = String(raw ?? "").trim();
  if (!s) return DEFAULT_ENGINE_SIGNALS.map((x) => ({ type: x.type as EngineSignal["type"], match: [...x.match], required: x.required }));
  try {
    const arr = JSON.parse(s);
    if (!Array.isArray(arr)) throw new Error("not array");
    const out: EngineSignal[] = [];
    for (const item of arr) {
      const type = String(item?.type ?? "");
      if (type !== "header_exact" && type !== "header_prefix" && type !== "body_path") continue;
      const match = Array.isArray(item?.match) ? item.match.map((m: unknown) => String(m).trim()).filter(Boolean) : [];
      if (!match.length) continue;
      out.push({ type, match, required: Boolean(item?.required) });
    }
    return out.length ? out : DEFAULT_ENGINE_SIGNALS.map((x) => ({ type: x.type as EngineSignal["type"], match: [...x.match], required: x.required }));
  } catch {
    return DEFAULT_ENGINE_SIGNALS.map((x) => ({ type: x.type as EngineSignal["type"], match: [...x.match], required: x.required }));
  }
}

const RESERVED_PATHS = new Set(["/", "/v1", "/api", "/assets"]);

/**
 * 面板挂载路径：必须以 / 开头、不带结尾斜杠；不允许占用 /v1、/api 这类保留路径
 * （面板要独立于根域，所以默认 /panel，改它需要重启）。
 */
export function normalizePanelPath(raw: string): string {
  let p = String(raw ?? "").trim();
  if (!p.startsWith("/")) p = "/" + p;
  p = "/" + p.split("/").filter(Boolean).join("/");
  if (p === "" || RESERVED_PATHS.has(p.toLowerCase())) p = "/panel";
  return p;
}

export function loadConfig(env: Env): Config {
  const cfg: Config = {
    port: num(env.PORT, 8787),
    /* 默认只监听本机：面板/网关直连公网必须显式 HOST=0.0.0.0（并自行处理 TLS 反代） */
    host: env.HOST ?? "127.0.0.1",
    publicUrl: stripSlash(env.PUBLIC_URL ?? ""),
    dataDir: path.resolve(env.DATA_DIR ?? "./data"),
    panelPath: normalizePanelPath(env.PANEL_PATH ?? "/panel"),
    /* 更新检查：仓库、镜像源、是否走代理、服务端缓存时长 */
    updateRepo: (env.UPDATE_REPO ?? "MoTeam-cn/CodexGate").trim(),
    updateApiBase: stripSlash((env.UPDATE_API_BASE ?? "https://api.github.com").trim() || "https://api.github.com"),
    updateUseProxy: bool(env.UPDATE_USE_PROXY, true),
    updateCacheSec: num(env.UPDATE_CACHE_SEC, 6 * 3600),
    secret: env.SECRET ?? "",

    upstreamBase: stripSlash(env.UPSTREAM_BASE ?? CHATGPT_CODEX_BASE_URL),
    upstreamProxy: String(env.UPSTREAM_PROXY ?? env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? env.ALL_PROXY ?? "").trim(),
    transportAlpn: env.UPSTREAM_ALPN ?? RUSTLS_ALPN,
    tlsMin: env.TLS_MIN ?? "TLSv1.2",
    tlsMax: env.TLS_MAX ?? "TLSv1.3",
    tlsCiphers: resolveCiphers(env.TLS_CIPHERS),
    tlsEcdhCurve: env.TLS_ECDH_CURVE ?? RUSTLS_ECDH_GROUPS,
    tlsSigalgs: env.TLS_SIGALGS ?? RUSTLS_SIGALGS,
    proxyTls: String(env.UPSTREAM_PROXY_TLS ?? "off").toLowerCase() === "terminated" ? "terminated" : "off",
    bodyNormalize: String(env.BODY_NORMALIZE ?? "canonical").toLowerCase() === "off" ? "off" : "canonical",
    egressBlockLoc: String(env.EGRESS_BLOCK_LOC ?? "CN,IR,KP,SY,CU").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),
    maxSockets: Math.max(1, num(env.UPSTREAM_MAX_SOCKETS, 32)),
    upstreamTimeoutMs: num(env.UPSTREAM_TIMEOUT_MS, 600000),
    sseIdleTimeoutMs: num(env.SSE_IDLE_TIMEOUT_MS, 300000),
    imageTimeoutMs: num(env.IMAGE_TIMEOUT_MS, 900000),
    maxBodyBytes: num(env.MAX_BODY_BYTES, 32 * 1024 * 1024),
    shutdownGraceMs: num(env.SHUTDOWN_GRACE_MS, 5000),

    ipCheckMode: pick(env.IP_CHECK, ["off", "warn", "block"] as const, "block"),
    ipCheckUrl: env.IP_CHECK_URL ?? "https://api.ipify.org?format=json",

    guardMode: pick<GuardMode>(env.GUARD_MODE, ["strict", "lenient", "off"] as const, "strict"),
    guardRequire: String(env.GUARD_REQUIRE ?? "user-agent,originator").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    injectMissing: bool(env.INJECT_MISSING, false),
    headerMode: pick<HeaderMode>(env.HEADER_MODE, ["canonical", "union", "off"] as const, "canonical"),
    fingerprintOriginator: env.FINGERPRINT_ORIGINATOR ?? DEFAULT_ORIGINATOR,
    fingerprintUaVersion: env.FINGERPRINT_UA_VERSION ?? env.CODEX_VERSION ?? CODEX_CLI_VERSION,
    fingerprintOs: env.FINGERPRINT_OS ?? DEFAULT_OS,
    fingerprintArch: env.FINGERPRINT_ARCH ?? DEFAULT_ARCH,
    fingerprintTerm: env.FINGERPRINT_TERM ?? DEFAULT_UA_TERM,
    fingerprintMode: pick<FingerprintMode>(env.CODEX_FINGERPRINT_MODE, ["off", "device", "session", "full"] as const, "off"),
    sessionStickyTtlSec: Math.max(60, num(env.SESSION_STICKY_TTL_SEC, 86400)),
    reasoningConflict: pick<ReasoningConflict>(env.REASONING_CONFLICT, ["strict", "strip", "off"] as const, "strict"),
    telemetryInspect: pick(env.TELEMETRY_INSPECT, ["block", "strip", "log", "off"] as const, "strip"),

    modelValidation: String(env.MODEL_VALIDATION ?? "strict").toLowerCase() === "off" ? "off" : "strict",
    modelDisabled: String(env.MODEL_DISABLED ?? "").split(/[,\s]+/).map((x) => x.trim()).filter(Boolean),
    contextGuard: pick(env.CONTEXT_GUARD, ["block", "log", "off"] as const, "block"),
    contextHeadroom: (() => { const v = Number(env.CONTEXT_HEADROOM ?? "0.1"); return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.1; })(),
    imageModel: env.IMAGE_MODEL ?? "gpt-image-2",
    /* codex 客户端内置常量是 gpt-image-2；1.5 是真透明回退，1 是老版本 */
    imageModels: (env.IMAGE_MODELS ?? "gpt-image-2,gpt-image-1.5,gpt-image-1")
      .split(",").map((s) => s.trim()).filter(Boolean),

    modelAuditMode: pick<ModelAuditMode>(env.MODEL_AUDIT_MODE, ["log", "block", "off"] as const, "log"),
    modelAuditAlertPct: Math.max(0, Math.min(100, num(env.MODEL_AUDIT_ALERT_PCT, 20))),
    engineSignals: parseSignals(env.ENGINE_FINGERPRINT_SIGNALS),
    probeEnabled: bool(env.PROBE_ENABLED, false),
    probeIntervalSec: Math.max(60, num(env.PROBE_INTERVAL_SEC, 300)),

    /* 自用模式：开启后错误信息里才会带"去面板改 xxx"这类内部指引；对外的网关不该泄露这些 */
    selfUseMode: bool(env.SELF_USE_MODE, false),
    /* 非流式请求怎么处理：reject=直接拒（本网关是 codex 版，只认流式）/ aggregate=网关聚合 */
    streamPolicy: String(env.STREAM_POLICY ?? "reject").toLowerCase() === "aggregate" ? "aggregate" : "reject",
    tokenAutoRefresh: String(env.TOKEN_AUTO_REFRESH ?? "on").toLowerCase() !== "off",
    tokenRefreshIntervalSec: Math.max(15, num(env.TOKEN_REFRESH_INTERVAL_SEC, 60)),
    tokenRefreshLeadSec: Math.max(60, num(env.TOKEN_REFRESH_LEAD_SEC, 300)),
    usagePollSec: Math.max(60, num(env.USAGE_POLL_SEC, 900)),

    adminToken: env.ADMIN_TOKEN ?? "",
    oauthCallbackPort: num(env.OAUTH_CALLBACK_PORT, OAUTH_DEFAULT_PORT),
    logLevel: pick(env.LOG_LEVEL, ["debug", "info", "warn", "error"] as const, "info")
  };
  if (!cfg.secret) cfg.secret = "cgw-local";
  return cfg;
}

export function configWarnings(cfg: Config): string[] {
  const w: string[] = [];
  if (cfg.guardMode === "off") w.push("GUARD_MODE=off：任何客户端都能调用，建议只在调试时使用");
  if (!cfg.publicUrl) w.push("PUBLIC_URL 未设置：面板展示的接入地址会退回本机端口");
  if (cfg.injectMissing && cfg.guardMode === "strict") w.push("INJECT_MISSING=true 且 GUARD_MODE=strict：注入后必然通过，等同于放宽守卫");
  if (cfg.reasoningConflict === "strip") w.push("REASONING_CONFLICT=strip：换号时会剔除历史 reasoning，模型质量会下降");
  if (cfg.fingerprintMode !== "off") w.push("CODEX_FINGERPRINT_MODE=" + cfg.fingerprintMode + "：设备/会话标识会被收敛为账号级常量");
  return w;
}

/** 简易 .env 解析（KEY=VALUE，支持 # 注释与引号） */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[k] = v;
  }
  return out;
}
