import type { FastifyReply, FastifyRequest } from "fastify";
import type { IncomingMessage, ServerResponse } from "node:http";

export type RawHandler = (req: IncomingMessage, res: ServerResponse, request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/**
 * Fastify 官方推荐处理 SSE / 自管 body 的方式：reply.hijack() 交出控制权，
 * 之后直接用 Node 原生 req/res —— 这样框架不会碰 content-type、不会缓冲、不会重编码。
 * 挂在路由级 onRequest（解析之前），避免 Fastify 的 body parser 把流读走。
 */
export function raw(h: RawHandler) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    reply.hijack();
    /* 自管响应也要有 request-id，方便用户报障时对照 */
    if (!reply.raw.headersSent && !reply.raw.getHeader("x-request-id")) {
      reply.raw.setHeader("x-request-id", String(request.id));
    }
    try {
      await h(request.raw, reply.raw, request, reply);
    } catch (e: any) {
      /* hijack 之后 Fastify 不再管这个响应：这里不兜住，客户端会一直挂着等 */
      const err = e as Error;
      console.error("[raw] 处理 " + request.url + " 失败:", err?.stack ?? err?.message ?? err);
      try {
        if (!reply.raw.headersSent) {
          reply.raw.statusCode = 500;
          reply.raw.setHeader("content-type", "application/json; charset=utf-8");
          reply.raw.end(JSON.stringify({ error: { message: "网关内部错误", type: "server_error", code: "internal_error" } }));
        } else {
          reply.raw.end();
        }
      } catch { /* 响应对象已经不可用 */ }
    }
  };
}
