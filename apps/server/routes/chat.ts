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
import { withPriorityTier } from "#server/fast.ts";
import { detailFor, hintFor } from "#server/selfuse.ts";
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

  /** 日志里用的模型名（解析出请求体之后再填）：model 记客户端请求名，sentModel 记实际下发模型 */
  let logModel = "";
  let logSentModel = "";

  /** 网关自己拒绝也要进日志（详见 responses.ts 里同名工具） */
  const reject = (o: { status: number; code: string; message: string; type?: string }): void => {
    insertRequestLog(db, {
      reqId, ts: nowSec(), protocol: "chat", model: logModel, sentModel: logSentModel || logModel,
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
  /* `<真实模型>-fast` 虚拟模型：换回真实模型并强制 Fast 档位；日志 model 记请求名、sentModel 记下发名 */
  const fastBase = ctx.models.fastBaseFor(model);
  const sentModel = fastBase ?? model;
  logModel = model;
  logSentModel = sentModel;

  /* 请求摘要进日志：排查"客户端到底发了什么/要不要流式"时这是唯一线索 */
  const reqSummary = "stream=" + (chatReq.stream === true ? 1 : 0) +
    " msgs=" + (Array.isArray(chatReq.messages) ? chatReq.messages.length : 0) +
    " tools=" + (Array.isArray(chatReq.tools) ? chatReq.tools.length : 0);

  if (cfg.modelDisabled.includes(model) || cfg.modelDisabled.includes(sentModel)) {
    reject({ status: 404, code: "model_not_found", message: "模型 " + model + " 已被网关隐藏" });
    return;
  }
  const modelAllowed = !key || !key.modelAllow.length
    || key.modelAllow.includes(model) || key.modelAllow.includes(sentModel);
  if (key && !modelAllowed) {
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
  let rsBody = chatToResponses(chatReq, { defaultModel: fallbackModel });
  rsBody.model = sentModel;
  if (fastBase) rsBody = withPriorityTier(rsBody);
  /* 上游只支持流式，且不认 temperature/top_p 这类采样参数：统一剥掉再发 */
  const strippedParams = stripUnsupported(rsBody);
  if (rsBody.stream === true && !rsBody.stream_options) {
    rsBody.stream_options = { reasoning_summary_delivery: "sequential_cutoff" };
  }
  if (strippedParams.dropped.length) log.warn("chat 请求剥掉了上游不支持的参数：" + strippedParams.dropped.join(","));
  const pick = scheduler.pick({ sessionKey: sessionKey.key, kind: sessionKey.kind, exclude: new Set(), keyMode: key?.reasoningConflict ?? null, model: sentModel, protocol: "chat" });
  if (!pick.account) {
    reject({
      status: 503, code: "no_available_account", type: "server_error",
      message: detailFor(cfg, "号池没有可用账号（或都被接口白名单挡住了）", "当前没有可用的上游账号，请稍后重试")
    });
    return;
  }
  const account = await ctx.credentials.ensure(pick.account.id).catch(() => null);
  if (!account) {
    insertRequestLog(db, {
      reqId, ts: nowSec(), protocol: "chat", model, sentModel
        , status: 502, outcome: "upstream_error", errorCode: "credential_unavailable",
      latencyMs: Date.now() - started, accountId: pick.account.id, keyId: key?.id ?? null,
      clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
      detail: "账号凭据不可用（确保账号已登录且 refresh_token 未失效）"
    });
    sendError(res, { status: 502, code: "credential_unavailable", type: "server_error", requestId: reqId, message: "账号凭据不可用" });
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
    insertRequestLog(db, {
      reqId, ts: nowSec(), protocol: "chat", model, sentModel, accountId: account.id, keyId: key?.id ?? null,
      status: 502, outcome: "upstream_error", errorCode: "upstream_unreachable",
      latencyMs: Date.now() - started, clientIp: String(req.socket.remoteAddress ?? ""),
      userAgent: headerValue(req.headers["user-agent"]), detail: truncate("上游不可达：" + e.message, 600)
    });
    sendError(res, {
      status: 502, code: "upstream_unreachable", type: "server_error", requestId: reqId,
      message: detailFor(cfg, "上游不可达：" + e.message, "上游服务暂不可达，请稍后重试")
    });
    return;
  }

  /*
   * 401：access_token 可能在我们发出请求后被顶掉（另一处刷新/服务端撤销）。
   * 强制刷新一次再重发同一份 body —— 客户端不该看见这种"自己人"的失败。
   *
   * 关键：错误体只能读一次。以前这里读完 401 的 body 去刷新，刷新失败后上游对象没换，
   * 下面又对这个**已经读空的同一流**再 await 一次 readDecoded —— 那个 Promise 永远不会 resolve，
   * 于是客户端（尤其是套了 new-api 的时候）一直挂到超时，日志里也只有 4 秒后的 unlogged 占位。
   * 现在把第一次读到的错误体缓存下来复用；只有重试真的换了新响应才丢掉缓存。
   */
  let upstreamErrorBuf: Buffer | null = null;
  let refreshError = "";
  if (upstream.status === 401) {
    try {
      upstreamErrorBuf = await readDecoded(upstream.stream, upstream.headers, 64 * 1024, cfg.sseIdleTimeoutMs);
    } catch (e: any) {
      upstreamErrorBuf = Buffer.from("");
      ctx.log.warn("chat 读取 401 错误体失败 account=" + account.id + ": " + e.message);
    }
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
      upstreamErrorBuf = null;
    } catch (e: any) {
      refreshError = String(e?.message ?? e);
      ctx.log.warn("chat 401 后刷新令牌重试失败 account=" + account.id + " " + refreshError);
    }
  }

  if (upstream.status !== 200) {
    let text: string;
    try {
      const buf = upstreamErrorBuf ?? await readDecoded(upstream.stream, upstream.headers, 1024 * 1024, cfg.sseIdleTimeoutMs);
      text = buf.toString("utf8");
    } catch (e: any) {
      /* 错误体没读到也要回包 + 写日志，绝不再让客户端干等 */
      ctx.log.warn("chat 读取上游错误体失败 account=" + account.id + ": " + e.message);
      text = "上游返回 " + upstream.status + "，但错误体读取失败：" + String(e?.message ?? e);
    }
    const fail = classifyFailure(upstream.status, text, upstream.headers);
    if (fail.kind === "auth" && refreshError) {
      /* 刷新也救不回来：让它进冷却，别每个请求都打一次 401 */
      scheduler.report(account.id, "cooldown", 600, "chat 401 after refresh: " + refreshError.slice(0, 120));
    }
    insertRequestLog(db, {
      reqId, ts: nowSec(), protocol: "chat", model, sentModel, accountId: account.id, keyId: key?.id ?? null,
      status: upstream.status, outcome: "upstream_error", errorCode: fail.code || fail.kind,
      latencyMs: Date.now() - started, clientIp: String(req.socket.remoteAddress ?? ""),
      userAgent: headerValue(req.headers["user-agent"]),
      detail: truncate(reqSummary + " | " + text + (refreshError ? " | 刷新令牌失败: " + refreshError : ""), 600)
    });
    sendError(res, { status: upstream.status, code: fail.code || fail.kind, type: "upstream_error", requestId: reqId, message: (fail.message || truncate(text, 300)) });
    return;
  }

  /* 首字耗时：流式 / 聚合两条路径都记 */
  let ttftMs: number | null = null;
  const markFirstContent = () => {
    if (ttftMs === null) ttftMs = Date.now() - started;
  };

  if (!clientWantsStream) {
    /*
     * 这里必须兜住异常：collectResponseSse 抛错（上游空闲、解压失败、body 过大）
     * 以前会一路逃出 handler，客户端等到自己超时为止 —— 表现就是"一直没有响应"。
     */
    let collected: Awaited<ReturnType<typeof collectResponseSse>> | null = null;
    try {
      collected = await collectResponseSse(upstream.stream, upstream.headers, undefined, markFirstContent, cfg.sseIdleTimeoutMs);
    } catch (e: any) {
      log.warn("chat 聚合失败 account=" + account.id + ": " + e.message);
      const code = e?.code === "upstream_idle_timeout" ? "upstream_idle_timeout" : "aggregate_failed";
      reject({ status: 502, code, type: "server_error", message: "上游没有读完：" + String(e?.message ?? e).slice(0, 200) });
      return;
    }
    const parsed = collected.response;
    if (!parsed) {
      reject({ status: 502, code: "invalid_upstream_response", type: "server_error", message: "上游没有返回完整响应：" + (collected.error ?? "未知") });
      return;
    }
    const audit = new ModelAudit();
    audit.observe(parsed, "response.completed");
    const verdict = modelVerdict(sentModel, audit.model());
    const usage = usageFromResponseBody(parsed);
    insertRequestLog(db, {
      reqId, ts: nowSec(), protocol: "chat", model, sentModel, responseModel: audit.model(), modelAudit: verdict,
      accountId: account.id, keyId: key?.id ?? null, sessionId: built.sessionId, threadId: built.threadId,
      status: 200, outcome: "ok", latencyMs: Date.now() - started, ttftMs, usage,
      serviceTier: audit.serviceTier(), reasoningEffort: String(chatReq.reasoning_effort ?? ""),
      clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
      detail: reqSummary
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
      reqId, ts: nowSec(), protocol: "chat", model, sentModel,
      responseModel: audit.model(), modelAudit: modelVerdict(sentModel, audit.model()),
      accountId: account.id, keyId: key?.id ?? null, sessionId: built.sessionId, threadId: built.threadId,
      status: 200, outcome: "ok", latencyMs: Date.now() - started, ttftMs, usage,
      serviceTier: audit.serviceTier(), reasoningEffort: String(chatReq.reasoning_effort ?? ""),
      clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
      detail: reqSummary
    });
    if (key) addKeyUsage(db, key.id, usage, today());
  });
  decoded.on("error", (e: Error) => {
    log.warn("chat 流错误: " + e.message);
    /*
     * 流中途断了：以前只 end() 不写日志，面板上这条请求就只剩 4 秒后的 unlogged 占位。
     * 客户端已经拿到 200 头，这里补一条真实日志（状态仍记 200，outcome 标明 stream_error）。
     */
    if (!finished) {
      try {
        insertRequestLog(db, {
          reqId, ts: nowSec(), protocol: "chat", model, sentModel,
          responseModel: audit.model(), modelAudit: modelVerdict(sentModel, audit.model()),
          accountId: account.id, keyId: key?.id ?? null, sessionId: built.sessionId, threadId: built.threadId,
          status: 200, outcome: "stream_error", errorCode: "stream_error",
          latencyMs: Date.now() - started, ttftMs, usage, serviceTier: audit.serviceTier(),
          clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
          detail: truncate(reqSummary + " " + e.message, 400)
        });
        if (key) addKeyUsage(db, key.id, usage, today());
      } catch { /* 日志失败不影响收尾 */ }
    }
    try { res.end(); } catch { /* ignore */ }
  });
  res.on("close", () => upstream.stream.destroy());
}
