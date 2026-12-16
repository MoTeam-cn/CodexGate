import type { IncomingMessage, ServerResponse } from "node:http";
import { readJson } from "#server/http/body.ts";
import { sendJson, sendError } from "#server/http/respond.ts";
import { adminAuthorized } from "#server/auth.ts";
import { listAccounts, getAccount, deleteAccount, reviveAccount, setWeight, setAccountProtocols, createAccount, findSameOauthAccount, updateAccountTokens } from "#server/store/accounts.ts";
import { listKeys, createKey, deleteKey, setKeyEnabled, setKeyProtocols, splitProtocols } from "#server/store/keys.ts";
import { queryRequestLogs, auditSummary, tokenSummary } from "#server/store/logs.ts";
import { allSettings, setSetting } from "#server/store/settings.ts";
import { listBindings, countBindings } from "#server/store/sticky.ts";
import { refreshAccountUsage } from "#server/pool/usage.ts";
import { exchangeCode, parseIdToken, revokeToken } from "#server/oauth.ts";
import { checkEgress, testConnectivity } from "#server/net/ipcheck.ts";
import { HOT_KEYS, RESTART_KEYS, isHotKey, coerceValue, writeHotValueToFile } from "#server/config-file.ts";
import { probeResults, runProbe } from "#server/audit/probe.ts";
import { probeImage } from "#server/audit/image-probe.ts";
import { parseUsageSnapshot } from "#server/pool/usage.ts";
import { createLogger } from "#server/logger.ts";
import { nowSec, redact, uuidv4 } from "#server/utils.ts";
import type { AppContext } from "#server/context.ts";

const EDITS: Record<string, string> = {
  guardMode: "guardMode", injectMissing: "injectMissing", fingerprintMode: "fingerprintMode",
  reasoningConflict: "reasoningConflict", telemetryInspect: "telemetryInspect", contextGuard: "contextGuard",
  modelAuditMode: "modelAuditMode", imageModel: "imageModel"
};

/** 加密通道下由 secure.ts 预先解析好的请求（跳过头部校验与读流） */
export interface PanelPre {
  action: string;
  body: any;
  authed: boolean;
  url: string;
}

import { VERSION } from "#server/version.ts";
import { checkUpdate } from "#server/update/check.ts";
import { tokenInfo } from "#server/pool/credentials.ts";
import { startTask, getTask } from "#server/panel/tasks.ts";

/** 支持的接口名（白名单只认这几个，其它一律忽略掉，避免手滑写错） */
const KNOWN_PROTOCOLS = ["responses", "chat", "images", "models", "usage"];

function toProtocols(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  const list = Array.isArray(input) ? input : splitProtocols(String(input));
  return list.map((s) => String(s).trim()).filter((s) => KNOWN_PROTOCOLS.includes(s));
}

export async function handlePanelApi(
  ctx: AppContext,
  req: IncomingMessage,
  res: ServerResponse,
  pre?: PanelPre
): Promise<void> {
  const { db, cfg } = ctx;
  if (!pre?.authed && !adminAuthorized(db, cfg, req)) {
    sendError(res, { status: 401, code: "panel_unauthorized", type: "authentication_error", message: "面板未登录（用面板口令登录，或给自动化留的 X-Admin-Token）" });
    return;
  }
  const url = new URL(pre?.url ?? req.url ?? "/panel/api", "http://localhost");
  const action = pre?.action ?? url.searchParams.get("action") ?? "";
  const isPost = pre ? pre.body !== undefined : (req.method ?? "GET").toUpperCase() === "POST";
  const body: any = pre ? pre.body ?? {} : isPost ? await readJson(req, 4 * 1024 * 1024).catch(() => ({})) : {};

  try {
    switch (action) {
      case "overview": {
        const accounts = listAccounts(db);
        sendJson(res, 200, {
          version: VERSION,
          accounts: {
            total: accounts.length,
            active: accounts.filter((a) => a.status === "active").length,
            exhausted: accounts.filter((a) => a.status === "exhausted").length,
            error: accounts.filter((a) => a.status === "error" || a.status === "disabled").length
          },
          keys: listKeys(db).length,
          sticky: countBindings(db),
          audit: auditSummary(db, 24),
          tokens: tokenSummary(db, 24),
          models: { count: ctx.models.slugs().length, fetchedAt: ctx.models.fetchedAt(), stale: ctx.models.isStale() },
          now: nowSec()
        });
        return;
      }
      /* 轮询后台任务（生图自检等耗时动作） */
      case "task.status": {
        const id = String(url.searchParams.get("id") ?? body?.id ?? "");
        const task = getTask(id);
        if (!task) { sendError(res, { status: 404, code: "task_not_found", message: "任务不存在或已过期" }); return; }
        sendJson(res, 200, task);
        return;
      }

      case "accounts": {
        const list = listAccounts(db).map((a) => ({
          id: a.id, name: a.name, email: a.email, planType: a.planType, accountId: a.accountId,
          authMode: a.authMode, status: a.status, weight: a.weight, disabledReason: a.disabledReason,
          protocols: a.protocols,
          cooldownUntil: a.cooldownUntil, exhaustedUntil: a.exhaustedUntil,
          primaryUsed: a.primaryUsed, primaryWindowMin: a.primaryWindowMin, primaryResetAt: a.primaryResetAt,
          secondaryUsed: a.secondaryUsed, secondaryWindowMin: a.secondaryWindowMin, secondaryResetAt: a.secondaryResetAt,
          creditsBalance: a.creditsBalance, creditsUnlimited: a.creditsUnlimited,
          usageCheckedAt: a.usageCheckedAt, usageError: a.usageError, usageRaw: a.usageRaw,
          usage: (() => {
            /* 优先用规范化快照；老数据则现场解析原始 JSON */
            if (a.usageNorm) { try { return JSON.parse(a.usageNorm); } catch { /* 落回下面 */ } }
            if (a.usageRaw) { try { return parseUsageSnapshot(JSON.parse(a.usageRaw)); } catch { /* ignore */ } }
            return null;
          })(),
          lastError: a.lastError, lastErrorAt: a.lastErrorAt, lastRefresh: a.lastRefresh,
          hasAccessToken: !!a.accessToken, hasRefreshToken: !!a.refreshToken, hasApiKey: !!a.apiKey,
          /* 令牌健康：过期时间、剩余秒数、能否刷新（面板那一列直接用它，不猜） */
          token: tokenInfo(a, cfg.tokenRefreshLeadSec)
        }));
        sendJson(res, 200, { accounts: list, probes: probeResults() });
        return;
      }
      case "account.create": {
        const apiKey = String(body.apiKey ?? "").trim();
        if (!apiKey) { sendError(res, { status: 400, code: "missing_api_key", message: "缺少 apiKey" }); return; }
        const acc = createAccount(db, {
          name: String(body.name ?? "api-key-" + uuidv4().slice(0, 6)),
          authMode: "api_key", apiKey
        });
        sendJson(res, 200, { ok: true, id: acc.id });
        return;
      }
      /* 手动刷新某个账号的令牌（面板按钮）；刷新成功会自动把 error 状态拉回 active */
      case "account.refresh": {
        const id = Number(body.id ?? 0);
        if (!id) { sendError(res, { status: 400, code: "missing_id", message: "缺少账号 id" }); return; }
        try {
          const acc = await ctx.credentials.forceRefresh(id);
          sendJson(res, 200, { ok: true, token: tokenInfo(acc, cfg.tokenRefreshLeadSec) });
        } catch (e: any) {
          sendError(res, { status: 400, code: "refresh_failed", message: "刷新失败：" + e.message });
        }
        return;
      }

      case "account.refreshToken": {
        const refreshToken = String(body.refreshToken ?? "").trim();
        if (!refreshToken) { sendError(res, { status: 400, code: "missing_refresh_token", message: "缺少 refreshToken" }); return; }
        const { refreshAccessToken } = await import("#server/oauth.ts");
        const set = await refreshAccessToken(cfg, refreshToken, "forced");
        const info = parseIdToken(set.idToken);
        const existing = findSameOauthAccount(db, info);
        if (existing) {
          updateAccountTokens(db, existing.id, { accessToken: set.accessToken, refreshToken: set.refreshToken ?? refreshToken, idToken: set.idToken ?? undefined });
          sendJson(res, 200, { ok: true, id: existing.id, updated: true });
          return;
        }
        const acc = createAccount(db, {
          name: info.name ?? info.email ?? "oauth-" + uuidv4().slice(0, 6),
          email: info.email, planType: info.planType, accountId: info.accountId, userId: info.userId,
          authMode: "oauth", accessToken: set.accessToken,
          refreshToken: set.refreshToken ?? refreshToken, idToken: set.idToken,
          fingerprintSeed: uuidv4()
        });
        sendJson(res, 200, { ok: true, id: acc.id, created: true });
        return;
      }
      case "account.oauth.begin": {
        const mode = String(body.mode ?? "auto") === "manual" ? "manual" : "auto";
        const url = await ctx.oauth.begin(mode);
        const redirectUri = "http://127.0.0.1:" + cfg.oauthCallbackPort + "/auth/callback";
        sendJson(res, 200, { url, redirectUri, mode, pending: ctx.oauth.pendingCount() });
        return;
      }
      case "account.oauth.status": {
        sendJson(res, 200, { status: ctx.oauth.status(), pending: ctx.oauth.pendingCount() });
        return;
      }
      case "account.oauth.callback": {
        const input = String(body.input ?? body.callbackUrl ?? body.code ?? "");
        const t0 = Date.now();
        const result = await ctx.oauth.completeManually(input, String(body.state ?? ""));
        ctx.log.info("登录回调处理完成：" + (Date.now() - t0) + "ms（ok=" + result.ok + "）");
        if (!result.ok && /用过|消费|invalid_grant/i.test(result.message)) {
          const okAt = ctx.oauth.lastSuccessAt();
          if (okAt && nowSec() - okAt < 180) {
            sendJson(res, 200, { ok: true, message: "这个 code 刚才已经被本机的自动回调用掉了，账号已经在池子里（无需重复提交）", at: okAt });
            return;
          }
        }
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }
      case "account.oauth.cancel": {
        ctx.oauth.cancel();
        sendJson(res, 200, { ok: true });
        return;
      }
      case "account.update": {
        const id = Number(body.id);
        if (body.weight !== undefined) setWeight(db, id, Number(body.weight));
        if (body.protocols !== undefined) setAccountProtocols(db, id, toProtocols(body.protocols));
        if (body.action === "revive") reviveAccount(db, id);
        if (body.action === "delete") {
          const acc = getAccount(db, id);
          if (acc?.refreshToken) await revokeToken(cfg, acc.refreshToken);
          deleteAccount(db, id);
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      case "account.usage": {
        const ids = body.id ? [Number(body.id)] : listAccounts(db).map((a) => a.id);
        for (const id of ids) await refreshAccountUsage(db, cfg, createLogger(cfg), id);
        sendJson(res, 200, { ok: true, refreshed: ids.length });
        return;
      }
      /* 更新检查（服务端出口，可走代理/镜像）：前端在浏览器直连失败时用它 */
      case "update.check": {
        const r = await checkUpdate(cfg, body.force === true);
        sendJson(res, 200, r);
        return;
      }

      /* 生图自检：真的发一次 /images/generations，确认模型 id 与账号权限 */
      /* 生图自检：真发一次上游生图，几十秒很正常 → 起任务立刻返回 taskId，前端轮询 */
      case "image.test": {
        const model = String(body.model ?? cfg.imageModel).trim() || cfg.imageModel;
        const allow = cfg.imageModels.length ? cfg.imageModels : [cfg.imageModel];
        if (!allow.includes(model)) {
          sendError(res, {
            status: 400, code: "model_not_available",
            message: "生图模型 " + model + " 不在允许清单里（当前允许：" + allow.join(" / ") + "）"
          });
          return;
        }
        const wantId = body.accountId ? Number(body.accountId) : null;
        /* 账号/凭据先解析好（快），真正的生图放到后台跑 */
        let account = wantId ? getAccount(db, wantId) : null;
        if (!account) {
          const pick = ctx.scheduler.pick({ sessionKey: "", kind: "none", exclude: new Set<number>(), keyMode: null, model, protocol: "images" });
          if (!pick.account) {
            sendError(res, { status: 503, code: "no_available_account", message: "号池没有可用账号，先登录一个再测" });
            return;
          }
          account = pick.account;
        }
        const accountId = account.id;
        const task = startTask("image.test", async () => {
          const fresh = (await ctx.credentials.ensure(accountId).catch(() => null)) ?? getAccount(db, accountId);
          if (!fresh) throw new Error("拿不到可用凭据");
          try {
            return await probeImage(cfg, fresh, model);
          } catch (e: any) {
            return { ok: false, model, accountId, status: 0, latencyMs: 0, bytes: 0, format: null, message: String(e?.message ?? e) };
          }
        });
        sendJson(res, 200, { ok: true, taskId: task.id, status: task.status, model, accountId });
        return;
      }

      case "account.probe": {
        const id = Number(body.id);
        const acc = getAccount(db, id);
        if (!acc) { sendError(res, { status: 404, code: "account_not_found", message: "账号不存在" }); return; }
        /* 模型必须来自该账号自己的列表；没传就用首选（codex 优先） */
        let model = String(body.model ?? "").trim();
        if (!model) model = ctx.models.preferredFor(id);
        if (!model) {
          sendError(res, { status: 400, code: "no_model", message: "这个账号还没有模型列表，先点『刷新模型』再探活" });
          return;
        }
        const allowed = ctx.models.slugsFor(id);
        if (allowed.length && !allowed.includes(model)) {
          sendError(res, { status: 400, code: "model_not_available", message: "该账号的模型列表里没有 " + model + "，请重新选择" });
          return;
        }
        const r = await runProbe(cfg, acc, model);
        sendJson(res, 200, r);
        return;
      }
      case "keys": {
        sendJson(res, 200, { keys: listKeys(db).map((k) => ({ ...k, hash: undefined, passthroughKey: k.passthroughKey ? "***" : null })) });
        return;
      }
      case "key.create": {
        const { key, plaintext } = createKey(db, {
          name: String(body.name ?? "key-" + uuidv4().slice(0, 6)),
          useCodexFingerprint: body.useCodexFingerprint !== false,
          reasoningConflict: body.reasoningConflict || null,
          modelAllow: Array.isArray(body.modelAllow) ? body.modelAllow : String(body.modelAllow ?? "").split(",").map((s: string) => s.trim()).filter(Boolean),
          protocols: toProtocols(body.protocols),
          rpm: Number(body.rpm ?? 0), dailyTokens: Number(body.dailyTokens ?? 0),
          passthroughKey: body.passthroughKey ? String(body.passthroughKey) : null
        });
        sendJson(res, 200, { ok: true, id: key.id, key: plaintext });
        return;
      }
      case "key.update": {
        const id = Number(body.id);
        if (body.action === "delete") deleteKey(db, id);
        if (body.action === "enable") setKeyEnabled(db, id, true);
        if (body.action === "disable") setKeyEnabled(db, id, false);
        if (body.protocols !== undefined) setKeyProtocols(db, id, toProtocols(body.protocols));
        sendJson(res, 200, { ok: true });
        return;
      }
      case "logs": {
        const rows = queryRequestLogs(db, {
          limit: Number(url.searchParams.get("limit") ?? 100),
          offset: Number(url.searchParams.get("offset") ?? 0),
          keyId: url.searchParams.get("keyId") ? Number(url.searchParams.get("keyId")) : undefined,
          accountId: url.searchParams.get("accountId") ? Number(url.searchParams.get("accountId")) : undefined,
          audit: url.searchParams.get("audit") ?? undefined,
          sessionId: url.searchParams.get("sessionId") ?? undefined
        });
        sendJson(res, 200, { logs: rows });
        return;
      }
      case "runtimeLogs": {
        sendJson(res, 200, { logs: ctx.runtimeLog.query(Number(url.searchParams.get("limit") ?? 200)) });
        return;
      }
      case "sticky": {
        sendJson(res, 200, { bindings: listBindings(db, 200) });
        return;
      }
      case "settings": {
        const stored = allSettings(db);
        const overridden = Object.keys(stored).filter((k) => k.startsWith("hot.")).map((k) => k.slice(4));
        sendJson(res, 200, {
          version: VERSION,
          hot: {
            upstreamProxy: cfg.upstreamProxy, upstreamBase: cfg.upstreamBase,
            guardMode: cfg.guardMode, injectMissing: cfg.injectMissing, headerMode: cfg.headerMode,
            bodyNormalize: cfg.bodyNormalize, fingerprintMode: cfg.fingerprintMode,
            reasoningConflict: cfg.reasoningConflict, telemetryInspect: cfg.telemetryInspect,
            modelValidation: cfg.modelValidation, modelDisabled: cfg.modelDisabled,
            contextGuard: cfg.contextGuard, contextHeadroom: cfg.contextHeadroom,
            imageModel: cfg.imageModel, imageModels: cfg.imageModels,
            modelAuditMode: cfg.modelAuditMode, modelAuditAlertPct: cfg.modelAuditAlertPct,
            egressBlockLoc: cfg.egressBlockLoc, ipCheckMode: cfg.ipCheckMode,
            probeEnabled: cfg.probeEnabled, probeIntervalSec: cfg.probeIntervalSec,
            sessionStickyTtlSec: cfg.sessionStickyTtlSec, upstreamTimeoutMs: cfg.upstreamTimeoutMs
          },
          restart: {
            port: cfg.port, host: cfg.host, publicUrl: cfg.publicUrl, dataDir: cfg.dataDir,
            oauthCallbackPort: cfg.oauthCallbackPort, logLevel: cfg.logLevel,
            transportAlpn: cfg.transportAlpn, tlsMin: cfg.tlsMin, tlsMax: cfg.tlsMax,
            tlsEcdhCurve: cfg.tlsEcdhCurve, proxyTls: cfg.proxyTls, maxSockets: cfg.maxSockets,
            fingerprintOriginator: cfg.fingerprintOriginator, fingerprintUaVersion: cfg.fingerprintUaVersion,
            fingerprintOs: cfg.fingerprintOs, fingerprintArch: cfg.fingerprintArch, fingerprintTerm: cfg.fingerprintTerm,
            usagePollSec: cfg.usagePollSec, engineSignals: cfg.engineSignals
          },
          hotKeys: HOT_KEYS, restartKeys: RESTART_KEYS,
          configPath: ctx.configPath, overridden,
          egressBlocked: ctx.egressBlocked,
          stored
        });
        return;
      }
      case "net.test": {
        const r = await testConnectivity(cfg, body.proxy === undefined ? undefined : String(body.proxy));
        sendJson(res, 200, r);
        return;
      }
      case "settings.set": {
        const key = String(body.key ?? "");
        const value = body.value;
        if (!key) { sendError(res, { status: 400, code: "missing_key", message: "缺少 key" }); return; }
        if (key === "egress") {
          const r = await checkEgress(cfg);
          setSetting(db, "egressReport", JSON.stringify(r));
          ctx.egressBlocked = !r.ok && cfg.ipCheckMode === "block" && r.warnings.some((x) => x.includes("代理未生效") || x.includes("在告警名单内"));
          sendJson(res, 200, r);
          return;
        }
        if (!isHotKey(key)) {
          sendError(res, {
            status: 400, code: "restart_required",
            message: "「" + key + "」属于需要重启的配置：请改 " + ctx.configPath + " 的 restart 段，然后重启进程"
          });
          return;
        }
        const before = (cfg as any)[key];
        const typed = coerceValue(before, value);
        /* 更新源必须 https：防管理员误把 updateApiBase 指到内网明文/任意地址（SSRF 面） */
        if (key === "updateApiBase") {
          const u = String(typed ?? "").trim();
          if (!/^https:\/\//i.test(u)) {
            sendError(res, { status: 400, code: "invalid_update_base", message: "更新源地址必须以 https:// 开头（例：https://api.github.com 或 https://gh-proxy.com/https://api.github.com）" });
            return;
          }
        }
        (cfg as any)[key] = typed;
        /* 落库：面板覆盖层，重启后仍然生效（优先于 config.yaml） */
        setSetting(db, "hot." + key, Array.isArray(typed) ? typed.join(",") : String(typed));
        const wroteFile = writeHotValueToFile(ctx.configPath, key, typed);
        if (key === "upstreamProxy") {
          /* 换代理后旧连接不可复用，清掉 h2 会话池 */
          const { closeH2Sessions } = await import("#server/upstream/h2.ts");
          closeH2Sessions();
        }
        ctx.log.info("配置热更新 " + key + " = " + redact(JSON.stringify(typed)) + (wroteFile ? "（已同步 config.yaml）" : "（已落库）"));
        sendJson(res, 200, { ok: true, key, value: typed, persisted: wroteFile ? "config.yaml+db" : "db" });
        return;
      }
      case "models": {
        const accountId = url.searchParams.get("accountId") ? Number(url.searchParams.get("accountId")) : undefined;
        sendJson(res, 200, ctx.models.listForPanel(accountId));
        return;
      }
      case "models.refresh": {
        const accountId = body.accountId ? Number(body.accountId) : undefined;
        const r = accountId ? await ctx.models.refreshAccount(accountId, true) : await ctx.models.refresh(true);
        sendJson(res, 200, { ...r, models: ctx.models.listForPanel(accountId) });
        return;
      }
      default:
        sendError(res, { status: 404, code: "unknown_action", message: "未知操作: " + action });
    }
  } catch (e: any) {
    ctx.log.error("面板操作失败 " + action + ": " + e.message);
    sendError(res, { status: 500, code: "panel_error", message: e.message });
  }
}
