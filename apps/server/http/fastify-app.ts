import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { sendError } from "./respond.ts";
import { applyApiHeaders, applyHtmlHeaders, isSecureRequest } from "./headers.ts";
import v1Plugin from "./plugins/v1.ts";
import secureApiPlugin from "./plugins/secure-api.ts";
import panelStaticPlugin from "./plugins/panel-static.ts";
import type { AppContext } from "../context.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(HERE, "../../web/dist");
const FALLBACK_HTML = path.resolve(HERE, "../panel/panel.html");

/**
 * 组装 Fastify 实例。
 *
 * 结构（全部走插件，方便单测与复用）：
 *   v1Plugin            /v1/**                 （SSE/自管 body 的路由用 route 级 onRequest 抢流）
 *   secureApiPlugin     {panelPath}/api/**     （加密通道 + 初始化/登录 + 旧 action 兼容）
 *   panelStaticPlugin   {panelPath}/**         （面板本身，哈希路由 #/xxx；未知路径 404）
 *
 * 唯一一个全局 hook 是 WS 升级拒绝 —— 任何路径都可能来 WebSocket，必须统一降级。
 */
export function buildFastify(ctx: AppContext): FastifyInstance {
  const f = Fastify({
    logger: false,
    /* 短 id：cgw_1a2b3c4d5e6f7a8b（进响应头，也进日志，便于报障对号） */
    genReqId: () => "cgw_" + crypto.randomBytes(8).toString("hex"),
    bodyLimit: ctx.cfg.maxBodyBytes,
    trustProxy: true,
    ajv: { customOptions: { removeAdditional: false } }
  });

  f.addHook("onRequest", async (request, reply) => {
    if (String(request.headers["upgrade"] ?? "").toLowerCase() === "websocket") {
      reply.hijack();
      sendError(reply.raw, {
        status: 400,
        code: "unsupported_transport",
        type: "invalid_request_error",
        message: "CodexGate 只支持 HTTP SSE 传输；请在客户端配置里关闭 responses over WebSocket 后重试。"
      });
      return reply;
    }
    return undefined;
  });

  f.register(v1Plugin, { ctx });
  f.register(secureApiPlugin, { ctx });
  f.register(panelStaticPlugin, { panelPath: ctx.cfg.panelPath, distDir: DIST, fallbackHtml: FALLBACK_HTML });

  f.setErrorHandler((error, request, reply) => {
    ctx.log.error("路由异常 " + request.url + ": " + (error?.stack ?? error?.message ?? String(error)));
    if (reply.raw.headersSent) {
      try { reply.raw.end(); } catch { /* ignore */ }
      return;
    }
    const status = (error as any).statusCode && (error as any).statusCode >= 400 ? (error as any).statusCode : 500;
    reply.code(status).type("application/json; charset=utf-8").send({
      error: { message: status === 500 ? "网关内部错误" : String(error.message ?? "错误"), type: status === 500 ? "server_error" : "invalid_request_error", code: (error as any).code ?? null }
    });
  });

  f.setNotFoundHandler((request, reply) => {
    const accept = String(request.headers.accept ?? "");
    const wantsHtml = accept.includes("text/html") && !accept.includes("application/json");
    if (wantsHtml) {
      const panel = ctx.cfg.panelPath + "/";
      applyHtmlHeaders(reply.raw, String(request.id), isSecureRequest(request.headers, request.protocol));
      reply.code(404).type("text/html; charset=utf-8").send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>404 · CodexGate</title>
<style>
  :root { color-scheme: dark }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#101014; color:#e6e9f0;
         font:14px/1.7 system-ui,"Segoe UI",sans-serif }
  .box { text-align:center; padding:40px }
  .code { font-size:64px; font-weight:700; letter-spacing:2px;
          background:linear-gradient(120deg,#63e6be,#4c8dff); -webkit-background-clip:text; color:transparent }
  a { color:#4c8dff; text-decoration:none }
  code { background:#1b1d24; padding:2px 6px; border-radius:4px }
</style></head>
<body><div class="box">
  <div class="code">404</div>
  <p>这个路径不存在：<code>${request.url}</code></p>
  <p>管理面板在 <a href="${panel}">${panel}</a>；API 是 <code>/v1</code>。</p>
</div></body></html>`);
      return;
    }
    applyApiHeaders(reply.raw, String(request.id), isSecureRequest(request.headers, request.protocol));
    reply.code(404).type("application/json; charset=utf-8").send({
      error: { message: "not found: " + request.method + " " + request.url, type: "invalid_request_error", code: "not_found", request_id: String(request.id) }
    });
  });

  return f;
}
