import type { IncomingMessage, ServerResponse } from "node:http";
import { RESPONSE_DROP_HEADERS } from "#server/constants.ts";
import { takeReqId } from "#server/store/reqlog.ts";
import { readRaw, parseMultipart } from "#server/http/body.ts";
import { sendError, setUpstreamHeaders } from "#server/http/respond.ts";
import { buildOutboundHeaders, pairsToObject } from "#server/upstream/headers.ts";
import { callUpstream, readBody } from "#server/upstream/request.ts";
import { readDecoded } from "#server/upstream/decode.ts";
import { imageUrlForBase } from "#server/oauth.ts";
import { rawHeaderPairs, nowSec, truncate, headerValue } from "#server/utils.ts";
import { classifyFailure } from "#server/pool/exhaustion.ts";
import { insertRequestLog } from "#server/store/logs.ts";
import { detailFor } from "#server/selfuse.ts";
import type { AppContext } from "#server/context.ts";

/**
 * 生图：Codex 后端的 /images/generations 与 /images/edits。
 * 与推理不同：非流式、耗时长（默认 900s 预算）、不要提前吐字节（提前 200 会把上游的真实错误变成"不完整图片"）。
 */
export async function handleImages(ctx: AppContext, req: IncomingMessage, res: ServerResponse, auth: any, kind: "generations" | "edits"): Promise<void> {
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
      reqId, ts: nowSec(), protocol: "images", model: logModel, sentModel: logModel,
      status: o.status, outcome: o.status >= 500 ? "upstream_error" : "client_error", errorCode: o.code,
      latencyMs: Date.now() - started, accountId: null, keyId: key?.id ?? null,
      clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
      detail: o.message.slice(0, 600)
    });
    sendError(res, { ...o, type: o.type ?? "invalid_request_error", requestId: reqId });
  };

  const raw = await readRaw(req, cfg.maxBodyBytes);
  const contentType = String(req.headers["content-type"] ?? "");
  let payload: any;
  try {
    payload = parseImageRequest(raw, contentType, kind, cfg.imageModel);
  } catch (e: any) {
    reject({ status: 400, code: "invalid_request", message: "生图请求体解析失败：" + e.message });
    return;
  }

  const model = String(payload.model ?? cfg.imageModel);
  logModel = model;
  /* Key 级模型白名单对生图同样生效（此前漏了，白名单 Key 能绕过切到生图模型） */
  if (key && key.modelAllow.length && !key.modelAllow.includes(model)) {
    reject({ status: 403, code: "model_not_allowed", message: "该 Key 不允许使用模型 " + model });
    return;
  }
  if (cfg.modelDisabled.includes(model)) {
    reject({ status: 404, code: "model_not_found", message: "模型 " + model + " 已被网关隐藏" });
    return;
  }
  /* 生图模型不在 /models 目录里（codex 是编译期常量 gpt-image-2），
     所以只放行显式配置的清单，避免把任意 model 字符串转发给上游 */
  const imageAllowed = cfg.imageModels.length ? cfg.imageModels : [cfg.imageModel];
  if (!imageAllowed.includes(model)) {
    reject({
      status: 404, code: "model_not_found",
      message: detailFor(
        cfg,
        "生图模型 " + model + " 不在允许清单里（当前允许：" + imageAllowed.join(" / ") +
          "）。改「设置 → 生图模型」或 config.yaml 的 imageModels",
        "不支持的生图模型：" + model
      )
    });
    return;
  }
  if (!payload.prompt) {
    reject({ status: 400, code: "missing_prompt", message: "缺少 prompt" });
    return;
  }

  const exclude = new Set<number>();
  for (let attempt = 1; attempt <= 2; attempt++) {
    const pick = scheduler.pick({ sessionKey: "", kind: "none", exclude, keyMode: key?.reasoningConflict ?? null, model, protocol: "images" });
    if (!pick.account) {
      reject({
        status: 503, code: "no_available_account", type: "server_error",
        message: detailFor(cfg, "号池没有可用账号", "当前没有可用的上游账号，请稍后重试")
      });
      return;
    }
    // 生图不吃 reasoning，直接允许换号重试
    const account = await ctx.credentials.ensure(pick.account.id).catch(() => null);
    if (!account) { exclude.add(pick.account.id); continue; }

    const body: any = { ...payload, model };
    const built = buildOutboundHeaders({
      cfg, db, key, account, clientPairs,
      sessionKey: "", body, passthrough: !!(key && key.passthroughKey)
    });
    const headers = pairsToObject(built.pairs);
    headers["content-type"] = "application/json";
    headers["accept"] = "application/json";

    let upstream;
    try {
      upstream = await callUpstream(cfg, imageUrlForBase(cfg.upstreamBase, kind), {
        method: "POST", headers, body: Buffer.from(JSON.stringify(body)), timeoutMs: cfg.imageTimeoutMs
      });
      /* 401 说明令牌刚失效：刷新后重发一次（生图是一次性请求，重发不改变语义） */
      if (upstream.status === 401) {
        try { await readDecoded(upstream.stream, upstream.headers, 64 * 1024); } catch { /* ignore */ }
        try {
          const fresh = await ctx.credentials.forceRefresh(account.id);
          const rebuilt = buildOutboundHeaders({
            cfg, db, key, account: fresh, clientPairs,
            sessionKey: "", body, passthrough: !!(key && key.passthroughKey)
          });
          const h2 = pairsToObject(rebuilt.pairs);
          h2["content-type"] = "application/json";
          h2["accept"] = "application/json";
          upstream = await callUpstream(cfg, imageUrlForBase(cfg.upstreamBase, kind), {
            method: "POST", headers: h2, body: Buffer.from(JSON.stringify(body)), timeoutMs: cfg.imageTimeoutMs
          });
        } catch (e: any) {
          ctx.log.warn("生图 401 后刷新令牌重试失败 account=" + account.id + " " + e.message);
        }
      }
    } catch (e: any) {
      log.warn("生图上游不可达: " + e.message);
      exclude.add(account.id);
      continue;
    }

    const buf = await readDecoded(upstream.stream, upstream.headers, 64 * 1024 * 1024);
    const text = buf.toString("utf8");
    insertRequestLog(db, {
      reqId, ts: nowSec(), protocol: "images." + kind, model, sentModel: model,
      accountId: account.id, keyId: key?.id ?? null, status: upstream.status,
      outcome: upstream.status === 200 ? "ok" : "upstream_error",
      errorCode: upstream.status === 200 ? "" : classifyFailure(upstream.status, text, upstream.headers).kind,
      latencyMs: Date.now() - started,
      clientIp: String(req.socket.remoteAddress ?? ""), userAgent: headerValue(req.headers["user-agent"]),
      detail: truncate(text, 400)
    });

    if (upstream.status !== 200 && attempt === 1) {
      const fail = classifyFailure(upstream.status, text, upstream.headers);
      if (fail.kind === "rate_limit" || fail.kind === "overloaded" || fail.kind === "server" || fail.kind === "usage_limit") {
        exclude.add(account.id);
        continue;
      }
    }

    setUpstreamHeaders(res, upstream.headers, RESPONSE_DROP_HEADERS);
    res.setHeader("x-request-id", reqId);
    const genId = upstream.headers["x-codex-imagegen-request-id"];
    if (genId) res.setHeader("x-codex-imagegen-request-id", Array.isArray(genId) ? genId[0]! : genId);
    res.writeHead(upstream.status);
    res.end(buf);
    return;
  }

  sendError(res, {
    status: 502, code: "image_generation_failed", type: "server_error", requestId: reqId,
    message: detailFor(cfg, "生图请求失败（号池内没有可用账号或全部失败）", "生图请求失败，请稍后重试")
  });
}

/** OpenAI 标准客户端发 multipart（edits），codex 原生发 JSON（images:[{image_url|file_id}]） */
function parseImageRequest(raw: Buffer, contentType: string, kind: "generations" | "edits", defaultModel: string): any {
  if (contentType.includes("multipart/form-data")) {
    const parts = parseMultipart(raw, contentType);
    const out: any = { images: [] };
    for (const p of parts) {
      const text = p.data.toString("utf8");
      if (p.filename) {
        const mime = p.contentType || "image/png";
        out.images.push({ image_url: "data:" + mime + ";base64," + p.data.toString("base64") });
        continue;
      }
      if (p.name === "image" || p.name === "image[]") {
        out.images.push({ image_url: text });
        continue;
      }
      if (p.name === "n") out.n = Number(text) || 1;
      else if (p.name === "size") out.size = text;
      else if (p.name === "quality") out.quality = text;
      else if (p.name === "background") out.background = text;
      else if (p.name === "model") out.model = text;
      else if (p.name === "prompt") out.prompt = text;
      else if (p.name === "output_format") out.output_format = text;
      else if (p.name === "response_format") out.response_format = text;
    }
    if (kind === "generations") delete out.images;
    if (!out.model) out.model = defaultModel;
    return out;
  }
  const parsed = raw.length ? JSON.parse(raw.toString("utf8")) : {};
  if (!parsed.model) parsed.model = defaultModel;
  if (kind === "edits" && !Array.isArray(parsed.images)) {
    if (typeof parsed.image === "string") parsed.images = [{ image_url: parsed.image }];
    else if (Array.isArray(parsed.image)) parsed.images = parsed.image.map((x: any) => typeof x === "string" ? { image_url: x } : x);
    else parsed.images = [];
  }
  return parsed;
}
