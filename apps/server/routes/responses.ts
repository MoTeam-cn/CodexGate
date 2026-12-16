import type { IncomingMessage, ServerResponse } from "node:http";
import { H, RESPONSE_DROP_HEADERS } from "#server/constants.ts";
import { sessionKeyOf } from "#server/ids.ts";
import { takeReqId } from "#server/store/reqlog.ts";
import { readJson, readRaw } from "#server/http/body.ts";
import { sendError, sendJson, setUpstreamHeaders } from "#server/http/respond.ts";
import { buildOutboundHeaders, pairsToObject } from "#server/upstream/headers.ts";
import { callUpstream, readBody } from "#server/upstream/request.ts";
import { normalizeBody, normalizeHeaders, promptFingerprint } from "#server/upstream/normalize.ts";
import { decodeStream, readDecoded } from "#server/upstream/decode.ts";
import { createSSETap } from "#server/upstream/sse.ts";
import { responsesUrlForBase } from "#server/oauth.ts";
import { rawHeaderPairs, nowSec, truncate, headerValue } from "#server/utils.ts";
import { isGuardExempt, checkIdentity } from "#server/guard.ts";
import { classifyFailure, cooldownSeconds, isExhaustion, sealUntil, shouldFailover } from "#server/pool/exhaustion.ts";
import { ModelAudit, modelVerdict, usageFromResponseBody } from "#server/audit/model-audit.ts";
import { evaluateEngine } from "#server/audit/engine-signal.ts";
import { observeRateLimitHeaders } from "#server/pool/usage.ts";
import { relayTurnState } from "#server/pool/turn-state.ts";
import { stripReasoningItems, hasReasoningItems, estimateInputTokens } from "#server/translate/reasoning.ts";
import { withPriorityTier } from "#server/fast.ts";
import { collectResponseSse } from "#server/translate/collect.ts";
import { detailFor, hintFor } from "#server/selfuse.ts";
import { isContentDelta } from "#server/ttft.ts";
import { StringDecoder } from "node:string_decoder";
import { addKeyUsage, insertRequestLog } from "#server/store/logs.ts";
import { today } from "#server/store/keys.ts";
import { getAccount } from "#server/store/accounts.ts";
import type { AppContext } from "#server/context.ts";
import type { Account, TokenUsage } from "#server/types.ts";

const ZERO_USAGE: TokenUsage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };

export async function handleResponses(ctx: AppContext, req: IncomingMessage, res: ServerResponse, auth: any): Promise<void> {
  const { cfg, db, log, scheduler } = ctx;
  /* 与 v1 的兜底日志共用同一个 reqId，保证一条请求一行日志 */
  const reqId = takeReqId(req);
  const started = Date.now();
  const key = auth.apiKey;
  const clientPairs = rawHeaderPairs(req.rawHeaders);

  /** 日志里用的模型名（解析出 body 之后再填）：请求的是别名就记别名，sentModel 记真实下发模型 */
  let logModel = "";
  let logSentModel = "";
  /**
   * 网关自己拒绝的请求也要进日志 —— 否则面板上"这次请求从来没发生过"。
   * （上游报错/成功日志在下面各分支里；这里专管提前 return 的那些）
   */
  const reject = (o: { status: number; code: string; message: string; type?: string }): void => {
    insertRequestLog(db, {
      reqId, ts: nowSec(), protocol: "responses", model: logModel, sentModel: logSentModel || logModel,
      status: o.status, outcome: o.status >= 500 ? "upstream_error" : "client_error", errorCode: o.code,
      latencyMs: Date.now() - started, accountId: null, keyId: key?.id ?? null,
      clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
      detail: o.message.slice(0, 600)
    });
    sendError(res, { ...o, type: o.type ?? "invalid_request_error", requestId: reqId });
  };

  if (!isGuardExempt(req.method ?? "POST", req.url ?? "")) {
    const enforce = key ? key.useCodexFingerprint : true;
    if (enforce && cfg.guardMode !== "off") {
      const check = checkIdentity(clientPairs, cfg);
      if (!check.ok && cfg.guardMode === "strict") {
        reject({
          status: 400, code: "invalid_client_identity",
          message: "请求缺少 Codex 客户端身份头：" + check.missing.join(", ")
        });
        return;
      }
      if (!check.ok) log.warn("守卫放行（lenient）：缺少 " + check.missing.join(", "));
    }
  }

  const raw = await readRaw(req, cfg.maxBodyBytes);
  let body: any;
  try {
    body = JSON.parse(raw.toString("utf8") || "{}");
  } catch {
    reject({ status: 400, code: "invalid_json", message: "请求体不是合法 JSON" });
    return;
  }

  /* 客户端是不是要流式：normalize 会强制 stream=true，所以这里先记下来 */
  const clientWantsStream = body.stream === true;

  /*
   * 本网关对接的是 Codex 后端 —— 它只做流式。
   * 默认（streamPolicy=reject）直接拒绝非流式请求，把话说清楚；
   * 想兼容老客户端就把 streamPolicy 改成 aggregate，由网关聚合成 JSON。
   */
  if (!clientWantsStream && cfg.streamPolicy === "reject") {
    reject({
      status: 400, code: "stream_required",
      message: "本网关只支持流式响应：请在请求里设置 \"stream\": true。"
        + hintFor(cfg, "自用提示：若客户端不会发流式，把设置里的 streamPolicy 改成 aggregate，由网关把 SSE 聚合成 JSON")
    });
    return;
  }

  /* 请求规范化：去掉 chat 专有字段、补 codex 必带项，避免上游把这次请求看成"转译器" */
  const normalized = normalizeBody(body, { mode: cfg.bodyNormalize, hasReasoning: hasReasoningItems(body) });
  body = normalized.body;

  /*
   * 模型名解析：`<真实模型>-fast` 是网关提供的虚拟模型 ID → 换回真实模型，强制 Fast 档位。
   * 请求里显式带 service_tier:"fast" 的也归一成上游认的 "priority"。
   * 日志里 model 记客户端请求名、sentModel 记实际发给上游的模型名。
   */
  const clientModel = String(body.model ?? ctx.models.firstSlug());
  const fastBase = ctx.models.fastBaseFor(clientModel);
  const sentModel = fastBase ?? clientModel;
  if (fastBase) {
    body.model = sentModel;
    body = withPriorityTier(body);
  } else if (typeof body.service_tier === "string" && body.service_tier.trim().toLowerCase() === "fast") {
    body.service_tier = "priority";
  }
  const requestedTier = typeof body.service_tier === "string" ? body.service_tier : "";
  const requestedEffort = String(body?.reasoning?.effort ?? "");
  const fingerprint = promptFingerprint(body, sentModel);

  const requestedModel = sentModel;
  logModel = clientModel;
  logSentModel = sentModel;

  if (cfg.modelDisabled.includes(clientModel) || cfg.modelDisabled.includes(sentModel)) {
    reject({ status: 404, code: "model_not_found", message: "模型 " + clientModel + " 已被网关隐藏" });
    return;
  }
  const modelAllowed = !key || !key.modelAllow.length
    || key.modelAllow.includes(clientModel) || key.modelAllow.includes(sentModel);
  if (key && !modelAllowed) {
    reject({ status: 403, code: "model_not_allowed", message: "该 Key 不允许使用模型 " + clientModel });
    return;
  }

  if (cfg.contextGuard !== "off") {
    const ctxInfo = ctx.models.guardContextFor(requestedModel);
    if (ctxInfo.window > 0) {
      const est = estimateInputTokens(body);
      /* 预算 = min(可用窗口, max(窗口 × (1-余量), 自动压缩阈值))。
       * 不能抢在 codex 自己的自动压缩（默认 90% 窗口）之前拦截：被网关 400 的请求
       * 会让 codex 把线程记成"上下文已满"（set_total_tokens_full）并钉死后续所有请求。
       * 默认余量 0.1 时预算正好等于 90% 窗口（与自动压缩阈值齐平）；调大余量也不会低于它。 */
      const budget = Math.min(
        ctxInfo.usable,
        Math.max(Math.floor(ctxInfo.window * (1 - cfg.contextHeadroom)), ctxInfo.autoCompact)
      );
      if (est > budget) {
        const msg = "估算输入 " + est + " tokens 超过模型窗口预算 " + budget
          + "（context_window=" + ctxInfo.window + "，auto_compact_token_limit=" + ctxInfo.autoCompact + "）";
        if (cfg.contextGuard === "block") {
          reject({ status: 400, code: "context_length_exceeded", message: msg });
          return;
        }
        log.warn(msg);
      }
    }
  }

  const sessionKey = sessionKeyFrom(clientPairs, body, key?.id ?? 0);
  const exclude = new Set<number>();
  let attempt = 0;
  let stripped = 0;

  while (attempt < 3) {
    attempt++;
    const pick = scheduler.pick({
      sessionKey: sessionKey.key, kind: sessionKey.kind, exclude,
      keyMode: key?.reasoningConflict ?? null, model: requestedModel, protocol: "responses"
    });

    if (!pick.account) {
      if (pick.outcome === "broken") {
        reject({
          status: 409, code: "session_bound_account_unavailable",
          message: detailFor(
            cfg,
            "该会话已绑定账号 " + pick.boundAccountId + "，" + pick.reason + "。" + hintFor(cfg, "自用提示：REASONING_CONFLICT=strict 下不换号，请新开一个 thread 或改用 strip 模式"),
            "该会话绑定的账号当前不可用，请新开一个会话后重试"
          )
        });
      } else {
        reject({
          status: 503, code: "no_available_account", type: "server_error",
          message: detailFor(cfg, "号池没有可用账号（或都被接口白名单挡住了）", "当前没有可用的上游账号，请稍后重试")
        });
      }
      return;
    }

    if (pick.switchedFrom !== null && pick.switchedFrom !== undefined) {
      if (hasReasoningItems(body) && cfg.reasoningConflict !== "strip") {
        reject({
          status: 409, code: "session_bound_account_unavailable",
          message: detailFor(
            cfg,
            "会话原先绑定账号 " + pick.switchedFrom + "，该账号不可用；当前模式不允许带货换号（设置 REASONING_CONFLICT=strip 可降级继续）。",
            "该会话原先绑定的账号不可用，且当前会话带历史推理内容，无法自动换号；请新开会话后重试"
          )
        });
        return;
      }
    }

    let account: Account;
    try {
      account = await ctx.credentials.ensure(pick.account.id);
    } catch (e: any) {
      log.warn("账号 " + pick.account.id + " 凭据不可用: " + e.message);
      exclude.add(pick.account.id);
      if (attempt >= 3) {
        insertRequestLog(db, {
          reqId, ts: nowSec(), protocol: "responses", model: logModel, sentModel,
          status: 502, outcome: "upstream_error", errorCode: "credential_unavailable",
          latencyMs: Date.now() - started, accountId: pick.account.id, keyId: key?.id ?? null,
          clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
          detail: truncate("账号凭据不可用：" + e.message, 600)
        });
        sendError(res, {
          status: 502, code: "credential_unavailable", type: "server_error", requestId: reqId,
          message: detailFor(cfg, "账号凭据不可用：" + e.message, "上游账号凭据暂不可用，请稍后重试")
        });
        return;
      }
      continue;
    }

    const attemptBody = structuredClone(body);
    if (attempt > 1 || pick.switchedFrom) {
      if (cfg.reasoningConflict === "strip") {
        const r = stripReasoningItems(attemptBody);
        stripped += r.removed;
      }
    }

    const built = buildOutboundHeaders({
      cfg, db, key, account, clientPairs, sessionKey: sessionKey.key, body: attemptBody,
      passthrough: !!(key && key.passthroughKey)
    });

    const normalizedHeaders = normalizeHeaders(built.pairs, cfg.headerMode);
    const headers = pairsToObject(normalizedHeaders.pairs);
    const url = responsesUrlForBase(cfg.upstreamBase);
    let upstream;
    try {
      upstream = await callUpstream(cfg, url, {
        method: "POST",
        headers,
        body: Buffer.from(JSON.stringify(attemptBody)),
        timeoutMs: cfg.upstreamTimeoutMs
      });
    } catch (e: any) {
      log.warn("上游连接失败 account=" + account.id + " " + e.message);
      exclude.add(account.id);
      if (attempt >= 3) {
        insertRequestLog(db, {
          reqId, ts: nowSec(), protocol: "responses", model: logModel, sentModel,
          status: 502, outcome: "upstream_error", errorCode: "upstream_unreachable",
          latencyMs: Date.now() - started, accountId: account.id, keyId: key?.id ?? null,
          clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
          detail: truncate("上游不可达：" + e.message, 600)
        });
        sendError(res, { status: 502, code: "upstream_unreachable", type: "server_error", requestId: reqId, message: detailFor(cfg, "上游不可达：" + e.message, "上游服务暂不可达，请稍后重试") });
        return;
      }
      continue;
    }

    if (upstream.status !== 200) {
      const buf = await readDecoded(upstream.stream, upstream.headers, 1024 * 1024);
      const text = buf.toString("utf8");
      const fail = classifyFailure(upstream.status, text, upstream.headers);
      log.warn("上游 " + upstream.status + " account=" + account.id + " kind=" + fail.kind + " code=" + fail.code);

      if (isExhaustion(fail.kind)) {
        const until = sealUntil(fail.resetsAt, fail.windowMin);
        scheduler.report(account.id, "seal", until, "额度耗尽: " + fail.code);
        exclude.add(account.id);
        if (attempt < 3) continue;
      } else if (shouldFailover(fail.kind) && attempt < 3 && cfg.reasoningConflict !== "strict") {
        const secs = cooldownSeconds(fail.kind);
        if (secs > 0) scheduler.report(account.id, "cooldown", secs, "upstream " + upstream.status + " " + fail.kind);
        exclude.add(account.id);
        continue;
      } else if (fail.kind === "workspace") {
        scheduler.report(account.id, "disable", 0, "工作区无权限: " + fail.code);
      } else if (fail.kind === "auth") {
        /*
         * 401：先强制刷新再重试一次；刷新成功才换号/重试。
         * 刷新失败（API Key 账号本来就没有 refresh_token，或 refresh_token 已死）时，
         * 直接把上游 401 原样回给客户端，而不是 continue 到"没有可用账号"变成含糊的 503
         * —— 否则 new-api 这类中间层只看到 no_available_account，查不到真正原因。
         */
        let refreshed = false;
        try {
          await ctx.credentials.forceRefresh(account.id);
          refreshed = true;
        } catch (e: any) {
          log.warn("responses 401 后刷新令牌失败 account=" + account.id + ": " + e.message);
        }
        scheduler.report(account.id, "cooldown", 600, refreshed ? "401 after refresh" : "401 且刷新令牌失败");
        if (refreshed && attempt < 3) {
          exclude.add(account.id);
          continue;
        }
      }

      insertRequestLog(db, {
        reqId, ts: nowSec(), protocol: "responses", model: logModel, sentModel,
        status: upstream.status, outcome: "upstream_error", errorCode: fail.code || fail.kind,
        accountId: account.id, keyId: key?.id ?? null, sessionId: built.sessionId, threadId: built.threadId,
        latencyMs: Date.now() - started, reasoningStripped: stripped,
        clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
        detail: truncate(text, 800)
      });
      setUpstreamHeaders(res, upstream.headers, RESPONSE_DROP_HEADERS);
      res.writeHead(upstream.status);
      res.end(buf);
      return;
    }

    /*
     * 客户端要的是 JSON（stream 未设或 false）：
     * 我们已经按 stream=true 发的上游，这里把 SSE 聚合成一份完整的 response 对象返回。
     */
    /* 首字耗时：流式/聚合两条路径都要记 */
    let ttftMs: number | null = null;
    const markFirstContent = () => {
      if (ttftMs === null) ttftMs = Date.now() - started;
    };

    if (!clientWantsStream) {
      /* 同 chat：聚合读取抛错（空闲超时/解压失败/过大）必须就地兜住，否则客户端永远等不到响应 */
      let collected: Awaited<ReturnType<typeof collectResponseSse>>;
      try {
        collected = await collectResponseSse(upstream.stream, upstream.headers, undefined, markFirstContent, cfg.sseIdleTimeoutMs);
      } catch (e: any) {
        log.warn("responses 聚合失败 account=" + account.id + ": " + e.message);
        reject({
          status: 502,
          code: e?.code === "upstream_idle_timeout" ? "upstream_idle_timeout" : "aggregate_failed",
          type: "server_error",
          message: "上游没有读完：" + String(e?.message ?? e).slice(0, 200)
        });
        return;
      }
      const finalResponse = collected.response;
      if (!finalResponse) {
        insertRequestLog(db, {
          reqId, ts: nowSec(), protocol: "responses", model: logModel, sentModel,
          accountId: account.id, keyId: key?.id ?? null, status: 502, outcome: "upstream_error",
          errorCode: "aggregate_failed", latencyMs: Date.now() - started,
          clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
          detail: truncate(collected.error ?? "聚合失败", 400)
        });
        reject({ status: 502, code: "invalid_upstream_response", type: "server_error", message: "上游没有返回完整响应：" + (collected.error ?? "未知") });
        return;
      }
      const audit = new ModelAudit();
      audit.observe(finalResponse, "response.completed");
      const verdict = modelVerdict(sentModel, audit.model());
      const usage = usageFromResponseBody(finalResponse);
      insertRequestLog(db, {
        reqId, ts: nowSec(), protocol: "responses", model: logModel, sentModel,
        responseModel: audit.model(), modelAudit: verdict,
        accountId: account.id, keyId: key?.id ?? null, sessionId: built.sessionId, threadId: built.threadId,
        status: 200, outcome: "ok", latencyMs: Date.now() - started, ttftMs, usage, reasoningStripped: stripped,
        clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
        serviceTier: audit.serviceTier(), reasoningEffort: requestedEffort, promptFingerprint: fingerprint,
        detail: "aggregated events=" + collected.events + (normalized.changed.length ? " norm:" + normalized.changed.join(",") : "") +
          (normalized.droppedKeys.length ? " drop:" + normalized.droppedKeys.join(",") : "")
      });
      if (key) addKeyUsage(db, key.id, usage, today());
      const turnState2 = relayTurnState(db, sessionKey.key, account.id, upstream.headers, cfg.sessionStickyTtlSec);
      if (turnState2) res.setHeader(H.codexTurnState, turnState2);
      if (stripped) res.setHeader("x-cgw-reasoning-stripped", String(stripped));
      res.setHeader("x-cgw-aggregated", "1");
      sendJson(res, 200, finalResponse);
      return;
    }

    /* 200：SSE 逐字节透传 + 旁路嗅探 */
    const audit = new ModelAudit();
    const usage: TokenUsage = { ...ZERO_USAGE };
    const tap = createSSETap({
      onFrame: (event, data) => {
        let json: any = null;
        try { json = JSON.parse(data); } catch { return; }
        const type = event || String(json?.type ?? "");
        audit.observe(json, type);
        /* usage 在 completed 帧里；以前按 chunk 猜，分片跨块时会漏/误判，改成走嗅探器 */
        if (type === "response.completed" || type === "response.incomplete") {
          const u = usageFromResponseBody(json);
          usage.inputTokens = u.inputTokens;
          usage.cachedInputTokens = u.cachedInputTokens;
          usage.cacheWriteInputTokens = u.cacheWriteInputTokens;
          usage.outputTokens = u.outputTokens;
          usage.reasoningTokens = u.reasoningTokens;
          usage.totalTokens = u.totalTokens;
        }
      }
    });

    const decoded = decodeStream(upstream.stream, upstream.headers);
    const turnState = relayTurnState(db, sessionKey.key, account.id, upstream.headers, cfg.sessionStickyTtlSec);
    const engine = evaluateEngine(upstream.headers, null, cfg.engineSignals);
    observeRateLimitHeaders(db, account.id, upstream.headers);

    setUpstreamHeaders(res, upstream.headers, RESPONSE_DROP_HEADERS);
    if (turnState) res.setHeader(H.codexTurnState, turnState);
    if (stripped) res.setHeader("x-cgw-reasoning-stripped", String(stripped));
    res.setHeader("x-request-id", reqId);
    res.writeHead(200, { "content-type": upstream.headers["content-type"] ?? "text/event-stream; charset=utf-8" });

    let finished = false;

    const finish = (outcome: string, errorCode = "") => {
      if (finished) return;
      finished = true;
      const verdict = modelVerdict(sentModel, audit.model());
      const observedTier = audit.serviceTier();
      const tierDowngraded = !!requestedTier && !!observedTier && requestedTier.toLowerCase() !== observedTier.toLowerCase();
      if (tierDowngraded) {
        ctx.runtimeLog.add("warn", "服务档位下降 req=" + reqId + " account=" + account.id + " 请求=" + requestedTier + " 实得=" + observedTier);
      }
      insertRequestLog(db, {
        reqId, ts: nowSec(), protocol: "responses", model: logModel, sentModel,
        responseModel: audit.model(), modelAudit: verdict,
        engineOk: engine === "engine_ok" ? true : engine === "engine_missing" ? false : null,
        accountId: account.id, keyId: key?.id ?? null, sessionId: built.sessionId, threadId: built.threadId,
        status: 200, outcome, latencyMs: Date.now() - started, ttftMs, usage, reasoningStripped: stripped,
        clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
        serviceTier: observedTier, reasoningEffort: requestedEffort, promptFingerprint: fingerprint,
        detail: [
          audit.hasConflict() ? "model_conflict frames=" + audit.frameCount() : "",
          tierDowngraded ? "tier_downgrade " + requestedTier + "->" + observedTier : "",
          normalized.changed.length ? "norm:" + normalized.changed.join(",") : "",
          normalized.droppedKeys.length ? "drop:" + normalized.droppedKeys.join(",") : ""
        ].filter(Boolean).join(" ")
      });
      if (key) addKeyUsage(db, key.id, usage, today());
      if (verdict === "mismatch") {
        ctx.runtimeLog.add("warn", "模型不匹配 req=" + reqId + " account=" + account.id + " sent=" + sentModel + " got=" + audit.model());
      }
    };

    /* 首字判定必须用增量解码后的文本：分片可能把"中文"切开，逐块 toString 会误判 */
    const ttftDecoder = new StringDecoder("utf8");
    let ttftBuf = "";
    decoded.on("data", (chunk: Buffer) => {
      if (ttftMs === null) {
        ttftBuf += ttftDecoder.write(chunk);
        if (isContentDelta(ttftBuf)) markFirstContent();
        if (ttftBuf.length > 65536) ttftBuf = ttftBuf.slice(-32768);
      }
      tap.push(chunk);
      if (!res.write(chunk)) (decoded as any).pause?.();
    });
    res.on("drain", () => (decoded as any).resume?.());
    decoded.on("end", () => { tap.end(); finish("ok"); res.end(); });
    decoded.on("error", (e: Error) => { log.warn("上游流错误: " + e.message); finish("stream_error", "stream_error"); try { res.end(); } catch { /* ignore */ } });
    upstream.stream.setTimeout(cfg.sseIdleTimeoutMs, () => {
      log.warn("上游 SSE 空闲超时 account=" + account.id);
      finish("idle_timeout", "idle_timeout");
      upstream.stream.destroy(new Error("idle timeout"));
      try { res.end(); } catch { /* ignore */ }
    });
    res.on("close", () => {
      if (!finished) { upstream.stream.destroy(); finish("client_closed", "client_closed"); }
    });
    return;
  }
}

function sessionKeyFrom(pairs: any[], body: any, apiKeyId: number): { key: string; kind: string } {
  const get = (name: string) => {
    const p = pairs.find((x) => x.name.toLowerCase() === name);
    return p ? p.value : "";
  };
  return sessionKeyOf({
    threadId: get(H.threadId) || get(H.conversationId),
    sessionId: get(H.sessionId) || get(H.sessionIdLegacy),
    promptCacheKey: typeof body?.prompt_cache_key === "string" ? body.prompt_cache_key : "",
    apiKeyId
  });
}

