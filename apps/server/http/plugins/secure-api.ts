import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { raw } from "#server/http/raw.ts";
import { applyApiHeaders, isSecureRequest } from "#server/http/headers.ts";
import { sendError } from "#server/http/respond.ts";
import { createSecureApi } from "#server/panel/secure.ts";
import { handlePanelApi } from "#server/panel/api.ts";
import type { AppContext } from "#server/context.ts";

export interface SecureApiOptions { ctx: AppContext }

/**
 * 面板接口（全部挂在 panelPath 下，跟面板一起搬走，根域只留 /v1 与 /healthz）：
 *
 *   GET  {panelPath}/api/handshake   公钥 + 身份签名（明文，无秘密）
 *   POST {panelPath}/api/handshake   交换临时公钥
 *   POST {panelPath}/api             加密信封（action / query / body / ticket 都在密文里）
 *   GET|POST {panelPath}/api?action= 旧的动作式接口，仅接受 X-Admin-Token（自动化/CI 用）
 */
export default fp<SecureApiOptions>(async function secureApiPlugin(f: FastifyInstance, opts: SecureApiOptions) {
  const api = createSecureApi(opts.ctx);
  const base = opts.ctx.cfg.panelPath;

  const hsGet = raw(async (req, res, request) => {
    applyApiHeaders(res, String(request.id), isSecureRequest(request.headers, request.protocol, request.socket.remoteAddress));
    await api.handshakeGet(req, res);
  });
  const hsPost = raw(async (req, res, request) => {
    applyApiHeaders(res, String(request.id), isSecureRequest(request.headers, request.protocol, request.socket.remoteAddress));
    await api.handshakePost(req, res);
  });

  /* 加密通道；带 ?action= 的旧请求转给动作式分发器（仅限本机回环，供 CI/自动化用） */
  const envelope = raw(async (req, res, request) => {
    applyApiHeaders(res, String(request.id), isSecureRequest(request.headers, request.protocol, request.socket.remoteAddress));
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.searchParams.get("action")) {
      const remote = String(req.socket?.remoteAddress ?? "");
      if (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote)) {
        sendError(res, { status: 404, code: "not_found", type: "invalid_request_error", message: "not found" });
        return;
      }
      await handlePanelApi(opts.ctx, req, res);
      return;
    }
    await api.apiPost(req, res);
  });

  f.get(base + "/api/handshake", { onRequest: hsGet }, async () => {});
  f.post(base + "/api/handshake", { onRequest: hsPost }, async () => {});
  f.get(base + "/api", { onRequest: envelope }, async () => {});
  f.post(base + "/api", { onRequest: envelope }, async () => {});
}, { name: "cgw-secure-api" });
