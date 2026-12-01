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
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "geolocation=(), microphone=(), camera=(), payment=(), usb=(), interest-cohort=()",
  "x-robots-tag": "noindex, nofollow"
};

/** 面板是自建页面：naive-ui 会注入内联 style，所以 style-src 需要 unsafe-inline，脚本仍然只允许自身 */
export const PANEL_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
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
export function applyApiHeaders(res: ServerResponse, requestId: string): void {
  applyHeaders(res, { ...PANEL_BASE_HEADERS, "cache-control": "no-store, no-cache, must-revalidate", "x-request-id": requestId });
}

/** 面板 HTML / 手写页面：加 CSP、强制不缓存（HTML 一旦被 CDN 缓存就会锁死旧版本） */
export function applyHtmlHeaders(res: ServerResponse, requestId?: string): void {
  applyHeaders(res, {
    ...PANEL_BASE_HEADERS,
    "content-security-policy": PANEL_CSP,
    "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
    "cdn-cache-control": "no-store",
    "surrogate-control": "no-store",
    ...(requestId ? { "x-request-id": requestId } : {})
  });
}

/** 带内容 hash 的静态资源：一年 immutable，CDN 可以放心缓存 */
export function applyAssetHeaders(res: ServerResponse): void {
  applyHeaders(res, {
    ...PANEL_BASE_HEADERS,
    "cache-control": "public, max-age=31536000, immutable",
    "cdn-cache-control": "public, max-age=31536000"
  });
}
