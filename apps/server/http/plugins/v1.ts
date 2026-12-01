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
import type { AppContext } from "../../context.ts";

export interface V1Options { ctx: AppContext }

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

  const gate = (res: ServerResponse, req: IncomingMessage, protocol?: string) => {
    if (ctx.egressBlocked) {
      sendError(res, {
        status: 503, code: "egress_blocked", type: "server_error",
        message: "出口不可用（IP_CHECK=block）：代理未生效或出口地区受限，请在面板「设置」里测试并修好代理"
      });
      return null;
    }
    const result = authenticate(ctx.db, ctx.cfg, req);
    if (!result.state) { unauthorized(res, result.reason); return null; }

    /* Key 级接口白名单：空 = 全开；填了就只能调列出来的那些 */
    const allowed = result.state.apiKey?.protocols ?? [];
    if (protocol && allowed.length && !allowed.includes(protocol)) {
      sendError(res, {
        status: 403, code: "endpoint_not_allowed", type: "permission_error",
        message: "这个 Key 不允许调用 /v1/" + (protocol === "chat" ? "chat/completions" : protocol) +
          "（当前白名单：" + allowed.join(", ") + "），请在面板「密钥」里调整"
      });
      return null;
    }
    return result.state;
  };

  f.post("/v1/responses", {
    onRequest: raw(async (req, res) => {
      const state = gate(res, req, "responses");
      if (!state) return;
      await handleResponses(ctx, req, res, state);
    })
  }, async () => {});

  f.post("/v1/chat/completions", {
    onRequest: raw(async (req, res) => {
      const state = gate(res, req, "chat");
      if (!state) return;
      await handleChat(ctx, req, res, state);
    })
  }, async () => {});

  f.post("/v1/images/generations", {
    onRequest: raw(async (req, res) => {
      const state = gate(res, req, "images");
      if (!state) return;
      await handleImages(ctx, req, res, state, "generations");
    })
  }, async () => {});

  f.post("/v1/images/edits", {
    onRequest: raw(async (req, res) => {
      const state = gate(res, req, "images");
      if (!state) return;
      await handleImages(ctx, req, res, state, "edits");
    })
  }, async () => {});

  f.get("/v1/models", {
    onRequest: raw(async (req, res) => {
      if (!gate(res, req, "models")) return;
      await handleModels(ctx, req, res);
    })
  }, async () => {});

  f.get("/v1/models/*", {
    onRequest: raw(async (req, res) => {
      if (!gate(res, req, "models")) return;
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
