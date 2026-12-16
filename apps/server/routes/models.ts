import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson, sendError } from "#server/http/respond.ts";
import { takeReqId } from "#server/store/reqlog.ts";
import { insertRequestLog } from "#server/store/logs.ts";
import { nowSec, truncate } from "#server/utils.ts";
import type { AppContext } from "#server/context.ts";

export async function handleModels(ctx: AppContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const started = Date.now();
  const reqId = takeReqId(req);
  const keyId = (req as any).__cgwKeyId ?? null;
  const url = new URL(req.url ?? "/v1/models", "http://localhost");
  const wantsCodexShape = url.searchParams.has("client_version");
  const id = url.pathname.replace(/^\/v1\/models\/?/, "");
  const log = (status: number, outcome: string, errorCode: string, detail = "") => {
    insertRequestLog(ctx.db, {
      reqId, ts: nowSec(), protocol: "models", model: id, sentModel: id,
      status, outcome, errorCode, latencyMs: Date.now() - started,
      keyId, clientIp: String(req.socket?.remoteAddress ?? ""),
      userAgent: String(req.headers["user-agent"] ?? ""), detail: truncate(detail, 400)
    });
  };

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
  if (id) {
    /* 指定某个模型：目录为空 / 模型不存在都要 404（不能因为目录还是空就回 200） */
    const hit = list.data.find((m: any) => m.id === id);
    if (!hit) {
      log(404, "client_error", "model_not_found", "模型不存在: " + id);
      sendError(res, { status: 404, code: "model_not_found", message: "模型不存在: " + id, requestId: reqId });
      return;
    }
    log(200, "ok", "", "model=" + id);
    sendJson(res, 200, hit);
    return;
  }

  if (!list.data.length) {
    log(200, "ok", "", "empty catalog");
    if (wantsCodexShape) { sendJson(res, 200, { models: [] }); return; }
    sendJson(res, 200, { object: "list", data: [] });
    return;
  }

  const etag = ctx.models.etag();
  if (etag) res.setHeader("etag", etag);
  log(200, "ok", "", "count=" + list.data.length + (wantsCodexShape ? " codex" : ""));
  if (wantsCodexShape) {
    sendJson(res, 200, { models: list.models });
    return;
  }
  sendJson(res, 200, { object: "list", data: list.data, models: list.models });
}
