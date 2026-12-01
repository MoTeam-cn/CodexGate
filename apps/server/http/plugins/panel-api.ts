import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { raw } from "../raw.ts";
import { handlePanelApi } from "../../panel/api.ts";
import type { AppContext } from "../../context.ts";

export interface PanelApiOptions { ctx: AppContext }

/** 面板 API：沿用动作式端点（?action=xxx），body 自管（可能是几 MB 的导入体） */
export default fp<PanelApiOptions>(async function panelApiPlugin(f: FastifyInstance, opts: PanelApiOptions) {
  const handler = raw(async (req, res) => handlePanelApi(opts.ctx, req, res));
  f.get("/panel/api", { onRequest: handler }, async () => {});
  f.post("/panel/api", { onRequest: handler }, async () => {});
  f.get("/panel/api/*", { onRequest: handler }, async () => {});
  f.post("/panel/api/*", { onRequest: handler }, async () => {});
}, { name: "cgw-panel-api" });
