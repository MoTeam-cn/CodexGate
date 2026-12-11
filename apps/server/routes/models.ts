import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson, sendError } from "#server/http/respond.ts";
import type { AppContext } from "#server/context.ts";

export async function handleModels(ctx: AppContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/v1/models", "http://localhost");
  const wantsCodexShape = url.searchParams.has("client_version");
  const id = url.pathname.replace(/^\/v1\/models\/?/, "");

  if (!ctx.models.fetchedAt()) {
    /* 首次没有任何快照：最多等 3 秒（上游慢时不能把客户端拖死），剩下的后台继续 */
    await Promise.race([
      ctx.models.refresh(false).catch(() => null),
      new Promise((resolve) => setTimeout(resolve, 3000))
    ]);
    if (!ctx.models.fetchedAt()) void ctx.models.refresh(false).catch(() => {});
  } else if (ctx.models.isStale()) {
    /* 有旧快照：后台刷新，不阻塞本次响应 */
    void ctx.models.refresh(false).catch(() => {});
  }

  const list = ctx.models.publicList();
  if (!list.data.length) {
    if (wantsCodexShape) { sendJson(res, 200, { models: [] }); return; }
    sendJson(res, 200, { object: "list", data: [] });
    return;
  }

  if (id) {
    const hit = list.data.find((m: any) => m.id === id);
    if (!hit) { sendError(res, { status: 404, code: "model_not_found", message: "模型不存在: " + id }); return; }
    sendJson(res, 200, hit);
    return;
  }

  const etag = ctx.models.etag();
  if (etag) res.setHeader("etag", etag);
  if (wantsCodexShape) {
    sendJson(res, 200, { models: list.models });
    return;
  }
  sendJson(res, 200, { object: "list", data: list.data, models: list.models });
}
