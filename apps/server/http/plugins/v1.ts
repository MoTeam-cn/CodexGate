import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import type { IncomingMessage, ServerResponse } from "node:http";
import { authenticate, apiKeyOf } from "../../auth.ts";
import { sendError, sendJson } from "../respond.ts";
import { raw } from "../raw.ts";
import { handleResponses } from "../../routes/responses.ts";
import { handleChat } from "../../routes/chat.ts";
import { handleImages } from "../../routes/images.ts";
import { handleModels } from "../../routes/models.ts";
import { usageToday } from "../../store/keys.ts";
import { tokenSummary } from "../../store/logs.ts";
import { newRequestId } from "../../ids.ts";
import { bindReqId, ensureLogged } from "../../store/reqlog.ts";
import { insertRequestLog } from "../../store/logs.ts";
import { nowSec } from "../../utils.ts";
import type { AppContext } from "../../context.ts";
import { detailFor } from "../../selfuse.ts";

export interface V1Options { ctx: AppContext }

/** 每条 /v1 请求都绑一个 reqId，并在响应关闭时检查"到底有没有写日志" */
function withLogging(ctx: AppContext, req: IncomingMessage, res: ServerResponse, protocol: string, run: (startedAt: number) => Promise<void>): void {
  const startedAt = Date.now();
  const rid = newRequestId();
  bindReqId(req, rid);
  (req as any).__cgwReqId = rid;
  res.on("close", () => {
    ensureLogged(ctx.db, req, {
      protocol,
      status: res.statusCode,
      startedAt,
      clientIp: String(req.socket?.remoteAddress ?? ""),
      userAgent: String(req.headers["user-agent"] ?? "")
    });
  });
  /*
   * 兜住 handler 里任何逃逸的异常。以前这里直接 void run()，异常被 promise 吞掉：
   * 客户端既拿不到响应也拿不到错误，只能等到自己超时 —— 这就是"一直没有响应"。
   */
  void run(startedAt).catch((e: any) => {
    const msg = String(e?.message ?? e);
    try {
      ctx.log.error("请求处理异常 protocol=" + protocol + " req=" + rid + ": " + msg);
      ctx.runtimeLog.add("error", "请求处理异常 " + protocol + ": " + msg.slice(0, 180));
    } catch { /* ignore */ }
    try {
      insertRequestLog(ctx.db, {
        reqId: rid, ts: nowSec(), protocol, status: 502, outcome: "upstream_error",
        errorCode: "handler_error", latencyMs: Date.now() - startedAt,
        clientIp: String(req.socket?.remoteAddress ?? ""), userAgent: String(req.headers["user-agent"] ?? ""),
        detail: ("网关内部异常：" + msg).slice(0, 600)
      });
    } catch { /* ignore */ }
    try {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(502, { "content-type": "application/json; charset=utf-8", "x-request-id": rid });
        res.end(JSON.stringify({
          error: {
            message: "网关处理异常：" + msg.slice(0, 200),
            type: "server_error",
            code: "handler_error"
          }
        }));
      } else if (!res.writableEnded) {
        try { res.end(); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  });
}

function unauthorized(res: ServerResponse, reason = "invalid_api_key"): void {
  sendError(res, {
    status: 401,
    code: reason === "missing_credentials" ? "missing_api_key" : reason,
    type: "authentication_error",
    message: "缺少或无效的网关 Key（Authorization: Bearer sk-cgw-...）"
  });
}

/**
 * /v1 路由。
 * 需要自管 body / 逐字节 SSE 的路由用 route 级 onRequest 抢流（见 ../raw.ts）；
 * 纯 JSON 端点走常规 handler。
 */
export default fp<V1Options>(async function v1Plugin(f: FastifyInstance, opts: V1Options) {
  const ctx = opts.ctx;

  /**
   * 网关在路由之前就拒绝的请求（鉴权失败 / 接口白名单 / 出口不可用）也要进日志，
   * 否则面板上"这次请求从来没发生过"——排查时最烦这种事。
   */
  const logGateReject = (req: IncomingMessage, res: ServerResponse, protocol: string, status: number, code: string, message: string, startedAt: number) => {
    const reqId = String((req as any).__cgwReqId ?? "");
    if (!reqId) return;
    try {
      insertRequestLog(ctx.db, {
        reqId, ts: nowSec(), protocol, status, outcome: "client_error", errorCode: code,
        latencyMs: Date.now() - startedAt,
        clientIp: String(req.socket?.remoteAddress ?? ""), userAgent: String(req.headers["user-agent"] ?? ""),
        detail: message.slice(0, 400)
      });
    } catch { /* 日志失败不影响响应 */ }
  };

  const gate = (res: ServerResponse, req: IncomingMessage, protocol?: string, startedAt = Date.now()) => {
    if (ctx.egressBlocked) {
      logGateReject(req, res, protocol ?? "", 503, "egress_blocked", "出口不可用", startedAt);
      sendError(res, {
        status: 503, code: "egress_blocked", type: "server_error",
        message: detailFor(ctx.cfg, "出口不可用（IP_CHECK=block）：代理未生效或出口地区受限，请在面板「设置」里测试并修好代理", "服务暂不可用，请稍后重试")
      });
      return null;
    }
    const result = authenticate(ctx.db, ctx.cfg, req);
    if (!result.state) {
      logGateReject(req, res, protocol ?? "", 401, result.reason === "missing_credentials" ? "missing_api_key" : String(result.reason ?? "invalid_api_key"), "鉴权失败", startedAt);
      unauthorized(res, result.reason);
      return null;
    }

    /* Key 级接口白名单：空 = 全开；填了就只能调列出来的那些 */
    const allowed = result.state.apiKey?.protocols ?? [];
    if (protocol && allowed.length && !allowed.includes(protocol)) {
      logGateReject(req, res, protocol, 403, "endpoint_not_allowed", "接口白名单拒绝", startedAt);
      sendError(res, {
        status: 403, code: "endpoint_not_allowed", type: "permission_error",
        message: detailFor(
          ctx.cfg,
          "这个 Key 不允许调用 /v1/" + (protocol === "chat" ? "chat/completions" : protocol) +
            "（当前白名单：" + allowed.join(", ") + "），请在面板「密钥」里调整",
          "当前凭据无权调用该接口"
        )
      });
      return null;
    }
    return result.state;
  };

  f.post("/v1/responses", {
    onRequest: raw(async (req, res) => {
      withLogging(ctx, req, res, "responses", async (startedAt) => {
        const state = gate(res, req, "responses", startedAt);
        if (!state) return;
        await handleResponses(ctx, req, res, state);
      });
    })
  }, async () => {});

  f.post("/v1/chat/completions", {
    onRequest: raw(async (req, res) => {
      withLogging(ctx, req, res, "chat", async (startedAt) => {
        const state = gate(res, req, "chat", startedAt);
        if (!state) return;
        await handleChat(ctx, req, res, state);
      });
    })
  }, async () => {});

  f.post("/v1/images/generations", {
    onRequest: raw(async (req, res) => {
      withLogging(ctx, req, res, "images.generations", async (startedAt) => {
        const state = gate(res, req, "images", startedAt);
        if (!state) return;
        await handleImages(ctx, req, res, state, "generations");
      });
    })
  }, async () => {});

  f.post("/v1/images/edits", {
    onRequest: raw(async (req, res) => {
      withLogging(ctx, req, res, "images.edits", async (startedAt) => {
        const state = gate(res, req, "images", startedAt);
        if (!state) return;
        await handleImages(ctx, req, res, state, "edits");
      });
    })
  }, async () => {});

  f.get("/v1/models", {
    onRequest: raw(async (req, res) => {
      const startedAt = Date.now();
      if (!gate(res, req, "models", startedAt)) return;
      await handleModels(ctx, req, res);
    })
  }, async () => {});

  f.get("/v1/models/*", {
    onRequest: raw(async (req, res) => {
      if (!gate(res, req, "models", startedAt)) return;
      await handleModels(ctx, req, res);
    })
  }, async () => {});

  f.get("/v1/usage", {
    schema: {
      response: {
        200: {
          type: "object",
          additionalProperties: true,
          properties: { keyId: { type: "integer" }, today: { type: "object", additionalProperties: true } }
        }
      }
    }
  }, async (request, reply) => {
    const result = authenticate(ctx.db, ctx.cfg, request.raw);
    if (!result.state) return reply.code(401).send({ error: { message: "无效的网关 Key", type: "authentication_error", code: result.reason } });
    const key = apiKeyOf(result.state);
    if (key) return reply.send({ keyId: key.id, today: usageToday(ctx.db, key.id) });
    return reply.send({ summary: tokenSummary(ctx.db, 24) });
  });

  /* 网关不存响应（store=false），这个入口只用于给出明确错误 */
  for (const p of ["/v1/responses", "/v1/responses/*"]) {
    f.get(p, {
      onRequest: raw(async (_req, res) => {
        sendError(res, {
          status: 400, code: "not_supported", type: "invalid_request_error", requestId: newRequestId(),
          message: "网关不存储响应（store=false），没有 GET /v1/responses 这个入口"
        });
      })
    }, async () => {});
  }
}, { name: "cgw-v1" });
