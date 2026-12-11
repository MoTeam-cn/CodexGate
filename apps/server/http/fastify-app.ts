import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { sendError } from "#server/http/respond.ts";
import { applyApiHeaders, applyHtmlHeaders, isSecureRequest } from "#server/http/headers.ts";
import v1Plugin from "#server/http/plugins/v1.ts";
import secureApiPlugin from "#server/http/plugins/secure-api.ts";
import panelStaticPlugin from "#server/http/plugins/panel-static.ts";
import type { AppContext } from "#server/context.ts";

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
    /*
     * 未知路径一律 404，并且**什么也不说**：
     *   - 不渲染 HTML 说明页（会告诉扫描器面板在哪，也显得这个网关很闲）
     *   - 浏览器拿到的是空 body，让它直接显示自己的 404
     *   - 只有明确要 JSON 的（/v1 下的客户端、Accept: application/json）才给结构化错误
     */
    applyApiHeaders(reply.raw, String(request.id), isSecureRequest(request.headers, request.protocol));

    const urlPath = request.url.split("?")[0] ?? "";
    const accept = String(request.headers.accept ?? "");
    const wantsJson = urlPath.startsWith("/v1") || accept.includes("application/json");

    if (wantsJson) {
      reply.code(404).type("application/json; charset=utf-8").send({
        error: {
          message: "not found: " + request.method + " " + urlPath,
          type: "invalid_request_error",
          code: "not_found",
          request_id: String(request.id)
        }
      });
      return;
    }

    reply.code(404).header("content-type", "text/plain; charset=utf-8").send();
  });

  return f;
}
