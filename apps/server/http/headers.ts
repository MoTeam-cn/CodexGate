import type { ServerResponse } from "node:http";

/**
 * 面板响应头。
 *
 * 分三档：
 *   panelApiHeaders —— 接口：绝不缓存 + 禁止嗅探 + 带 x-request-id
 *   panelHtmlHeaders —— 面板 HTML / 404 页：再加 CSP（面板是自建页面，必须自己扛住 XSS）
 *   assetHeaders    —— 带 hash 的静态资源：一年 immutable
 *
 * 注意：/v1 的响应不加这些。那是给 Codex 客户端的代理响应，
 * 多塞自定义头会破坏"像不像上游"的指纹，只加 x-request-id（上游自己也发）。
 */
export const PANEL_BASE_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "permissions-policy": "geolocation=(), microphone=(), camera=(), payment=(), usb=(), interest-cohort=()",
  "x-robots-tag": "noindex, nofollow"
};

/**
 * 只在「安全上下文」（https / localhost）才发的头。
 * 内网用 http://192.168.x.x 打开时浏览器会忽略它们并在控制台报警，
 * 我们本来也没有跨源隔离需求（不用 SharedArrayBuffer），所以干脆不发。
 */
export const SECURE_CONTEXT_HEADERS: Record<string, string> = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin"
};

/**
 * 请求是不是安全上下文（直连 https 或反代标了 X-Forwarded-Proto）。
 * X-Forwarded-Proto 只在本机回环来的请求上采信：直连客户端可以随便伪造这个头，
 * 不能让它决定安全头和 HSTS 判断（审计 L5）。
 */
export function isSecureRequest(headers: Record<string, unknown>, protocol?: string, remoteAddress?: string): boolean {
  if (protocol === "https") return true;
  const remote = String(remoteAddress ?? "");
  const fromLoopback = remote === "" || /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote);
  if (fromLoopback) {
    /* 反代后面：X-Forwarded-Proto 说了算 */
    const proto = headers["x-forwarded-proto"];
    const first = Array.isArray(proto) ? String(proto[0]) : String(proto ?? "");
    if (first.split(",")[0].trim() === "https") return true;
  }
  /* localhost / 127.0.0.1 浏览器也当安全上下文 */
  const host = String(headers["host"] ?? "");
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
}

/** 面板是自建页面：naive-ui 会注入内联 style，所以 style-src 需要 unsafe-inline，脚本仍然只允许自身 */
export const PANEL_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  /* 浏览器直连 GitHub Releases 的兜底（useUpdateCheck 第 2 步）需要放行 api.github.com；
     以前这里只有 'self'，CSP 会把兜底请求直接拦掉，只剩服务端这一条路 */
  "connect-src 'self' https://api.github.com",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'"
].join("; ");

export function applyHeaders(res: ServerResponse, headers: Record<string, string>): void {
  if (res.headersSent) return;
  for (const [k, v] of Object.entries(headers)) {
    if (!res.getHeader(k)) res.setHeader(k, v);
  }
}

/** 面板接口：不缓存、不嗅探、带 request-id */
export function applyApiHeaders(res: ServerResponse, requestId: string, secure = false): void {
  applyHeaders(res, {
    ...PANEL_BASE_HEADERS,
    ...(secure ? SECURE_CONTEXT_HEADERS : {}),
    "cache-control": "no-store, no-cache, must-revalidate",
    "x-request-id": requestId
  });
}

/** 面板 HTML / 手写页面：加 CSP、强制不缓存（HTML 一旦被 CDN 缓存就会锁死旧版本） */
export function applyHtmlHeaders(res: ServerResponse, requestId?: string, secure = false): void {
  applyHeaders(res, {
    ...PANEL_BASE_HEADERS,
    ...(secure ? SECURE_CONTEXT_HEADERS : {}),
    "content-security-policy": PANEL_CSP,
    "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
    "cdn-cache-control": "no-store",
    "surrogate-control": "no-store",
    ...(requestId ? { "x-request-id": requestId } : {})
  });
}

/** 带内容 hash 的静态资源：一年 immutable，CDN 可以放心缓存 */
export function applyAssetHeaders(res: ServerResponse, secure = false): void {
  applyHeaders(res, {
    ...PANEL_BASE_HEADERS,
    ...(secure ? SECURE_CONTEXT_HEADERS : {}),
    "cache-control": "public, max-age=31536000, immutable",
    "cdn-cache-control": "public, max-age=31536000"
  });
}
