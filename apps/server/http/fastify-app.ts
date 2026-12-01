import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { sendError } from "./respond.ts";
import healthPlugin from "./plugins/health.ts";
import v1Plugin from "./plugins/v1.ts";
import panelApiPlugin from "./plugins/panel-api.ts";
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
 *   healthPlugin        /healthz、/            （普通 handler + response schema）
 *   v1Plugin            /v1/**                 （SSE/自管 body 的路由用 route 级 onRequest 抢流）
 *   panelApiPlugin      /panel/api             （动作式端点，保留给自动化/兼容）
 *   secureApiPlugin     /api/**                （加密通道 + 初始化/登录）
 *   panelStaticPlugin   /、/*                  （面板挂在根路径，哈希路由 #/xxx）
 *
 * 唯一一个全局 hook 是 WS 升级拒绝 —— 任何路径都可能来 WebSocket，必须统一降级。
 */
export function buildFastify(ctx: AppContext): FastifyInstance {
  const f = Fastify({
    logger: false,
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

  f.register(healthPlugin, { ctx, distDir: DIST });
  f.register(v1Plugin, { ctx });
  f.register(panelApiPlugin, { ctx });
  f.register(secureApiPlugin, { ctx });
  f.register(panelStaticPlugin, { distDir: DIST, fallbackHtml: FALLBACK_HTML });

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
    reply.code(404).type("application/json; charset=utf-8").send({
      error: { message: "not found: " + request.method + " " + request.url, type: "invalid_request_error", code: "not_found" }
    });
  });

  return f;
}
