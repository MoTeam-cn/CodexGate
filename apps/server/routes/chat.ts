import type { IncomingMessage, ServerResponse } from "node:http";
import { sessionKeyOf } from "#server/ids.ts";
import { takeReqId } from "#server/store/reqlog.ts";
import { readJson } from "#server/http/body.ts";
import { sendError, sendJson } from "#server/http/respond.ts";
import { buildOutboundHeaders, pairsToObject } from "#server/upstream/headers.ts";
import { callUpstream, readBody } from "#server/upstream/request.ts";
import { decodeStream, readDecoded } from "#server/upstream/decode.ts";
import { responsesUrlForBase } from "#server/oauth.ts";
import { rawHeaderPairs, nowSec, truncate, headerValue } from "#server/utils.ts";
import { classifyFailure } from "#server/pool/exhaustion.ts";
import { chatToResponses } from "#server/translate/chat-to-responses.ts";
import { collectResponseSse } from "#server/translate/collect.ts";
import { createSSETap } from "#server/upstream/sse.ts";
import { stripUnsupported } from "#server/upstream/normalize.ts";
import { hintFor } from "#server/selfuse.ts";
import { StringDecoder } from "node:string_decoder";
import { isContentDelta } from "#server/ttft.ts";
import { translateFrame, responseToChat, newState } from "#server/translate/responses-to-chat.ts";
import { ModelAudit, modelVerdict, usageFromResponseBody } from "#server/audit/model-audit.ts";
import { addKeyUsage, insertRequestLog } from "#server/store/logs.ts";
import { today } from "#server/store/keys.ts";
import type { AppContext } from "#server/context.ts";

/** /v1/chat/completions：给只认 chat 协议的客户端用；内部一律走 Responses */
export async function handleChat(ctx: AppContext, req: IncomingMessage, res: ServerResponse, auth: any): Promise<void> {
  const { cfg, db, log, scheduler } = ctx;
  /* 与 v1 的兜底日志共用同一个 reqId，保证一条请求一行日志 */
  const reqId = takeReqId(req);
  const started = Date.now();
  const key = auth.apiKey;
  const clientPairs = rawHeaderPairs(req.rawHeaders);

  /** 日志里用的模型名（解析出请求体之后再填） */
  let logModel = "";

  /** 网关自己拒绝也要进日志（详见 responses.ts 里同名工具） */
  const reject = (o: { status: number; code: string; message: string; type?: string }): void => {
    insertRequestLog(db, {
      reqId, ts: nowSec(), protocol: "chat", model: logModel, sentModel: logModel,
      status: o.status, outcome: o.status >= 500 ? "upstream_error" : "client_error", errorCode: o.code,
      latencyMs: Date.now() - started, accountId: null, keyId: key?.id ?? null,
      clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
      detail: o.message.slice(0, 600)
    });
    sendError(res, { ...o, type: o.type ?? "invalid_request_error", requestId: reqId });
  };

  let chatReq: any;
  try {
    chatReq = await readJson(req, cfg.maxBodyBytes);
  } catch (e: any) {
    reject({ status: 400, code: "invalid_json", message: e.message });
    return;
  }

  const fallbackModel = ctx.models.firstSlug();
  const model = String(chatReq.model ?? fallbackModel);
  logModel = model;
  if (cfg.modelDisabled.includes(model)) {
    reject({ status: 404, code: "model_not_found", message: "模型 " + model + " 已被网关隐藏" });
    return;
  }
  if (key && key.modelAllow.length && !key.modelAllow.includes(model)) {
    reject({ status: 403, code: "model_not_allowed", message: "该 Key 不允许使用模型 " + model });
    return;
  }

  const sessionKey = sessionKeyOf({
    threadId: headerValue(req.headers["thread-id"] as any),
    sessionId: headerValue(req.headers["session-id"] as any) || headerValue(req.headers["x-session-id"] as any),
    promptCacheKey: "",
    apiKeyId: key?.id ?? 0
  });

  const clientWantsStream = chatReq.stream === true;
  if (!clientWantsStream && cfg.streamPolicy === "reject") {
    reject({
      status: 400, code: "stream_required",
      message: "本网关只支持流式响应：请在请求里设置 \"stream\": true。"
        + hintFor(cfg, "自用提示：若客户端不会发流式，把设置里的 streamPolicy 改成 aggregate，由网关把 SSE 聚合成 JSON")
    });
    return;
  }
  const rsBody = chatToResponses(chatReq, { defaultModel: fallbackModel });
  /* 上游只支持流式，且不认 temperature/top_p 这类采样参数：统一剥掉再发 */
  const strippedParams = stripUnsupported(rsBody);
  if (rsBody.stream === true && !rsBody.stream_options) {
    rsBody.stream_options = { reasoning_summary_delivery: "sequential_cutoff" };
  }
  if (strippedParams.dropped.length) log.warn("chat 请求剥掉了上游不支持的参数：" + strippedParams.dropped.join(","));
  const pick = scheduler.pick({ sessionKey: sessionKey.key, kind: sessionKey.kind, exclude: new Set(), keyMode: key?.reasoningConflict ?? null, model, protocol: "chat" });
  if (!pick.account) {
    reject({ status: 503, code: "no_available_account", type: "server_error", message: "号池没有可用账号（或都被接口白名单挡住了）" });
    return;
  }
  const account = await ctx.credentials.ensure(pick.account.id).catch(() => null);
  if (!account) {
    reject({ status: 502, code: "credential_unavailable", type: "server_error", message: "账号凭据不可用" });
    return;
  }

  const built = buildOutboundHeaders({
    cfg, db, key, account, clientPairs, sessionKey: sessionKey.key, body: rsBody,
    passthrough: !!(key && key.passthroughKey)
  });
  const headers = pairsToObject(built.pairs);

  let upstream;
  let bearerAccount = account;
  try {
    upstream = await callUpstream(cfg, responsesUrlForBase(cfg.upstreamBase), {
      method: "POST", headers, body: Buffer.from(JSON.stringify(rsBody)), timeoutMs: cfg.upstreamTimeoutMs
    });
  } catch (e: any) {
    sendError(res, { status: 502, code: "upstream_unreachable", type: "server_error", requestId: reqId, message: e.message });
    return;
  }

  /*
   * 401：access_token 可能在我们发出请求后被顶掉（另一处刷新/服务端撤销）。
   * 强制刷新一次再重发同一份 body —— 客户端不该看见这种"自己人"的失败。
   */
  if (upstream.status === 401) {
    try {
      await readDecoded(upstream.stream, upstream.headers, 64 * 1024);
    } catch { /* ignore */ }
    try {
      bearerAccount = await ctx.credentials.forceRefresh(account.id);
      const rebuilt = buildOutboundHeaders({
        cfg, db, key, account: bearerAccount, clientPairs, sessionKey: sessionKey.key, body: rsBody,
        passthrough: !!(key && key.passthroughKey)
      });
      upstream = await callUpstream(cfg, responsesUrlForBase(cfg.upstreamBase), {
        method: "POST", headers: pairsToObject(rebuilt.pairs), body: Buffer.from(JSON.stringify(rsBody)),
        timeoutMs: cfg.upstreamTimeoutMs
      });
    } catch (e: any) {
      ctx.log.warn("chat 401 后刷新令牌重试失败 account=" + account.id + " " + e.message);
    }
  }

  if (upstream.status !== 200) {
    const buf = await readDecoded(upstream.stream, upstream.headers, 1024 * 1024);
    const text = buf.toString("utf8");
    const fail = classifyFailure(upstream.status, text, upstream.headers);
    insertRequestLog(db, {
      reqId, ts: nowSec(), protocol: "chat", model, sentModel: model, accountId: account.id, keyId: key?.id ?? null,
      status: upstream.status, outcome: "upstream_error", errorCode: fail.code || fail.kind,
      latencyMs: Date.now() - started, clientIp: String(req.socket.remoteAddress ?? ""),
      userAgent: headerValue(req.headers["user-agent"]), detail: truncate(text, 600)
    });
    sendError(res, { status: upstream.status, code: fail.code || fail.kind, type: "upstream_error", requestId: reqId, message: fail.message || truncate(text, 300) });
    return;
  }

  /* 首字耗时：流式 / 聚合两条路径都记 */
  let ttftMs: number | null = null;
  const markFirstContent = () => {
    if (ttftMs === null) ttftMs = Date.now() - started;
  };

  if (!clientWantsStream) {
    const collected = await collectResponseSse(upstream.stream, upstream.headers, undefined, markFirstContent);
    const parsed = collected.response;
    if (!parsed) {
      sendError(res, { status: 502, code: "invalid_upstream_response", type: "server_error", requestId: reqId, message: "上游没有返回完整响应：" + (collected.error ?? "未知") });
      return;
    }
    const audit = new ModelAudit();
    audit.observe(parsed, "response.completed");
    const verdict = modelVerdict(model, audit.model());
    const usage = usageFromResponseBody(parsed);
    insertRequestLog(db, {
      reqId, ts: nowSec(), protocol: "chat", model, sentModel: model, responseModel: audit.model(), modelAudit: verdict,
      accountId: account.id, keyId: key?.id ?? null, sessionId: built.sessionId, threadId: built.threadId,
      status: 200, outcome: "ok", latencyMs: Date.now() - started, ttftMs, usage,
      clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"])
    });
    if (key) addKeyUsage(db, key.id, usage, today());
    sendJson(res, 200, responseToChat(parsed, model, reqId));
    return;
  }

  /* 流式：把 Responses 事件合成 chat chunk */
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-request-id": reqId });
  const state = newState(reqId, model);
  const audit = new ModelAudit();
  const usage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };

  /*
   * 上游的 TCP 分片不按字符边界切：一个中文（3 字节）或 emoji（4 字节）会被切在块边界上。
   * 以前每个 chunk 各自 chunk.toString("utf8") —— 被切开的那半个字符直接变成 U+FFFD（「���」）。
   * 现在用 StringDecoder 增量解码，半个字符留在 decoder 里等下一块拼完整；
   * 事件解析与 usage 累加交给旁路嗅探器（它内部同样增量解码）。
   */
  const decoder = new StringDecoder("utf8");
  /* 首字判定要看"累积解出来的文本"：帧头 pattern 可能跨块（一帧被切成好几段） */
  let ttftBuf = "";
  let finished = false;

  const tap = createSSETap({
    onFrame: (event, data) => {
      let json: any = null;
      try { json = JSON.parse(data); } catch { return; }
      const type = event || String(json?.type ?? "");
      audit.observe(json, type);
      const out = translateFrame(state, type, json);
      if (out) res.write(out);
      if (type === "response.completed" || type === "response.incomplete") {
        const u = usageFromResponseBody(json);
        Object.assign(usage, u);
        finished = true;
        res.write("data: [DONE]\n\n");
      }
    }
  });

  /* 上游会按 accept-encoding 回 gzip/zstd，必须先解码再解析（否则拿到的是一堆压缩字节） */
  const decoded = decodeStream(upstream.stream, upstream.headers);
  decoded.on("data", (raw: Buffer) => {
    const text = decoder.write(raw);
    /* 首字判定用增量解码后的累积文本：既不能拿原始分片 toString，也不能只看单块 */
    if (ttftMs === null) {
      ttftBuf += text;
      if (isContentDelta(ttftBuf)) markFirstContent();
      if (ttftBuf.length > 65536) ttftBuf = ttftBuf.slice(-32768);
    }
    tap.push(raw);
  });
  decoded.on("end", () => {
    tap.end();
    if (!finished) res.write("data: [DONE]\n\n");
    res.end();
    insertRequestLog(db, {
      reqId, ts: nowSec(), protocol: "chat", model, sentModel: model,
      responseModel: audit.model(), modelAudit: modelVerdict(model, audit.model()),
      accountId: account.id, keyId: key?.id ?? null, sessionId: built.sessionId, threadId: built.threadId,
      status: 200, outcome: "ok", latencyMs: Date.now() - started, ttftMs, usage,
      clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"])
    });
    if (key) addKeyUsage(db, key.id, usage, today());
  });
  decoded.on("error", (e: Error) => {
    log.warn("chat 流错误: " + e.message);
    try { res.end(); } catch { /* ignore */ }
  });
  res.on("close", () => upstream.stream.destroy());
}
