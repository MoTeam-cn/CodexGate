import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { raw } from "../raw.ts";
import { createSecureApi } from "../../panel/secure.ts";
import type { AppContext } from "../../context.ts";

export interface SecureApiOptions { ctx: AppContext }

/**
 * 面板加密通道：
 *   GET  /api/handshake   公钥 + 身份签名（明文，无秘密）
 *   POST /api/handshake   交换临时公钥
 *   POST /api             AES-GCM 信封，内部转给动作式分发器
 */
export default fp<SecureApiOptions>(async function secureApiPlugin(f: FastifyInstance, opts: SecureApiOptions) {
  const api = createSecureApi(opts.ctx);
  const handler = raw(async (req, res) => {
    if ((req.method ?? "GET").toUpperCase() === "GET") await api.get(req, res);
    else await api.post(req, res);
  });
  f.get("/api/handshake", { onRequest: handler }, async () => {});
  f.post("/api/handshake", { onRequest: handler }, async () => {});
  f.post("/api", { onRequest: handler }, async () => {});
}, { name: "cgw-secure-api" });
