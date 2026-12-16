import { loadConfig, configWarnings } from "#server/config.ts";
import { configFilePath, ensureConfigFile, loadConfigFile, isHotKey, coerceValue } from "#server/config-file.ts";
import { openDb } from "#server/store/db.ts";
import { createLogger } from "#server/logger.ts";
import { RuntimeLogBuffer } from "#server/store/logs.ts";
import { listAccounts, getAccount, createAccount, findSameOauthAccount, updateAccountTokens, isHealthy } from "#server/store/accounts.ts";
import { encryptLegacySecrets } from "#server/store/secrets-migrate.ts";
import { Scheduler } from "#server/pool/scheduler.ts";
import { getCredentialManager, isRefreshDeadAccount } from "#server/pool/credentials.ts";
import { refreshAccountUsage } from "#server/pool/usage.ts";
import { ModelsService } from "#server/models.ts";
import { OAuthCallbackServer, exchangeCode, parseIdToken } from "#server/oauth.ts";
import { checkEgress } from "#server/net/ipcheck.ts";
import { startProbeLoop } from "#server/audit/probe.ts";
import { sweepBindings, sweepTurnStateOrigins } from "#server/store/sticky.ts";
import { ensureAdminToken } from "#server/tokens.ts";
import { buildFastify } from "#server/http/fastify-app.ts";
import { setSetting, allSettings } from "#server/store/settings.ts";
import { uuidv4 } from "#server/utils.ts";
import type { FastifyInstance } from "fastify";
import type { AppContext } from "#server/context.ts";

export interface AppHandle {
  ctx: AppContext;
  fastify: FastifyInstance;
  adminToken: string;
  /** 后台出口自检（启动后由 index.ts 触发，不阻塞监听） */
  runEgressCheck: () => Promise<void>;
  /** 监听端口，返回实际监听地址（port=0 时由内核分配） */
  listen: (port: number, host: string) => Promise<string>;
  close: () => Promise<void>;
}

export async function createApp(env: Record<string, string | undefined>): Promise<AppHandle> {
  /* 配置来源三层：config.yaml < 环境变量 < 面板覆盖层（数据库） */
  const configPath = configFilePath(env);
  const fileCfg = loadConfigFile(configPath);
  const cfg = loadConfig({ ...fileCfg.env, ...env });
  ensureConfigFile(configPath, cfg);
  const db = openDb(cfg.dataDir);
  const runtimeLog = new RuntimeLogBuffer(db);
  const log = createLogger(cfg, (level, msg) => runtimeLog.add(level, msg));

  /* 老库里的明文令牌/透传 Key 自动补加密（幂等；读取端本来就兼容明文，迁移失败也不影响启动） */
  try {
    const migrated = encryptLegacySecrets(db);
    if (migrated.accounts || migrated.keys) log.info("已把历史明文凭据补加密：账号 " + migrated.accounts + " 个、Key " + migrated.keys + " 个");
  } catch (e: any) {
    log.warn("历史凭据补加密失败（不影响启动）: " + e.message);
  }

  /* 老版本把 email 当账号名写进库了：这里用 id_token 里的昵称回填一次 */
  try {
    for (const acc of listAccounts(db)) {
      if (!acc.idToken) continue;
      if (acc.name && acc.email && acc.name !== acc.email) continue;
      const info = parseIdToken(acc.idToken);
      if (info.name && info.name !== acc.name) {
        db.raw.prepare("UPDATE accounts SET name = ?, updated_at = ? WHERE id = ?").run(info.name, Math.floor(Date.now() / 1000), acc.id);
      }
    }
  } catch { /* 回填失败不影响启动 */ }

  const models = new ModelsService(db, cfg, log);
  const scheduler = new Scheduler(db, cfg);
  /* 和用量轮询共享同一份 CredentialManager：同一账号的刷新去重表是同一张 */
  const credentials = getCredentialManager(db, cfg, log);

  const oauth = new OAuthCallbackServer(cfg, log, async (code, verifier, redirectUri) => {
    const set = await exchangeCode(cfg, code, verifier, redirectUri);
    const info = parseIdToken(set.idToken);
    const existing = findSameOauthAccount(db, info);
    if (existing) {
      updateAccountTokens(db, existing.id, { accessToken: set.accessToken, refreshToken: set.refreshToken ?? undefined, idToken: set.idToken ?? undefined });
      void models.refreshAccount(existing.id, true).catch(() => {});
      return { accountId: existing.id, created: false };
    }
    const acc = createAccount(db, {
      name: info.name ?? info.email ?? "oauth-" + uuidv4().slice(0, 6),
      email: info.email, planType: info.planType, accountId: info.accountId, userId: info.userId,
      authMode: "oauth", accessToken: set.accessToken, refreshToken: set.refreshToken, idToken: set.idToken,
      fingerprintSeed: uuidv4()
    });
    log.info("新账号已登录 #" + acc.id + " " + (info.name ?? "") + " " + (info.email ?? ""));
    /* 后台预热模型列表：登录接口不因此变慢，等用户打开"模型/探活"时通常已经就绪 */
    void models.refreshAccount(acc.id, true).catch(() => {});
    return { accountId: acc.id, created: true };
  });

  const ctx: AppContext = { cfg, configPath, egressBlocked: false, db, log, runtimeLog, scheduler, credentials, models, oauth };

  /* 面板改过的 hot 值（落库）覆盖文件与环境变量 */
  if (fileCfg.error) log.warn("config.yaml 解析失败，已忽略：" + fileCfg.error);
  const stored = allSettings(db);
  let overrides = 0;
  for (const [k, v] of Object.entries(stored)) {
    if (!k.startsWith("hot.")) continue;
    const key = k.slice(4);
    if (!isHotKey(key)) continue;
    (cfg as any)[key] = coerceValue((cfg as any)[key], v);
    overrides++;
  }
  log.info("配置：" + configPath + (fileCfg.exists ? "（已加载）" : "（首次生成）") + (overrides ? " · 面板覆盖 " + overrides + " 项" : ""));

  for (const warning of configWarnings(cfg)) log.warn(warning);

  const admin = ensureAdminToken(db, cfg);
  if (admin.generated) log.warn("面板登录密钥已生成（只打印一次）：" + admin.token);

  /* 出口自检放到后台：之前串行探测要 40~50 秒，把启动拖死了 */
  const runEgressCheck = async () => {
    if (cfg.ipCheckMode === "off") return;
    const t0 = Date.now();
    try {
      const report = await checkEgress(cfg);
      setSetting(db, "egressReport", JSON.stringify(report));
      log.info("出口自检（" + (Date.now() - t0) + "ms）：" + report.message);
      for (const w of report.warnings) log.warn("出口告警：" + w);
      if (cfg.ipCheckMode === "block" && report.warnings.some((x) => x.includes("代理未生效") || x.includes("在告警名单内"))) {
        ctx.egressBlocked = true;
        log.error("出口不可用（IP_CHECK=block）：/v1 请求会被 503 拒绝，修好代理后重启或在面板里测试");
      } else {
        ctx.egressBlocked = false;
      }
    } catch (e: any) {
      log.warn("出口自检失败: " + e.message);
    }
  };

  const fastify = buildFastify(ctx);

  const timers: NodeJS.Timeout[] = [];

  /**
   * 令牌巡检：链式 setTimeout（不是 setInterval），每轮重新读 cfg，
   * 这样面板里改「自动刷新/间隔/提前量」立刻生效，不用重启。
   *
   * 规则：只处理 oauth 且有 refresh_token 的账号，且只有"快过期"或"已经过期"才真去刷。
   *   - refresh_token 已被判定永久失效（status=error 且 disabled_reason 标了失效）的账号跳过，
   *     不再每轮拿死票去打 OpenAI；重新登录会把状态拉回 active。
   *   - 失效由 CredentialManager.onRefreshFailure 统一记 error/日志，这里只给临时错误补一行"稍后自动重试"。
   */
  const tokenSweep = async () => {
    if (!cfg.tokenAutoRefresh) return;
    for (const a of listAccounts(db)) {
      if (a.authMode !== "oauth" || !a.refreshToken) continue;
      if (isRefreshDeadAccount(a)) continue;
      if (!credentials.needsRefresh(a)) continue;
      try {
        await credentials.ensure(a.id);
      } catch (e: any) {
        if (isRefreshDeadAccount(getAccount(db, a.id) ?? a)) continue;
        log.warn("令牌巡检失败 #" + a.id + "（稍后自动重试）: " + e.message);
      }
    }
  };
  const scheduleTokenSweep = () => {
    const t = setTimeout(async () => {
      try { await tokenSweep(); } catch (e: any) { log.warn("令牌巡检异常: " + e.message); }
      scheduleTokenSweep();
    }, Math.max(15, cfg.tokenRefreshIntervalSec) * 1000);
    t.unref?.();
    timers.push(t);
  };
  scheduleTokenSweep();
  {
    const t = setInterval(async () => {
      for (const a of listAccounts(db)) {
        if (a.authMode !== "oauth" || !isHealthy(a)) continue;
        /* 已判定 refresh_token 失效的账号不轮询用量：refreshAccountUsage 内部也会挡，这里先省一次调用 */
        if (isRefreshDeadAccount(a)) continue;
        try { await refreshAccountUsage(db, cfg, log, a.id); } catch { /* 内部已记录 */ }
      }
    }, cfg.usagePollSec * 1000);
    t.unref?.(); timers.push(t);
  }
  {
    const t = setInterval(() => { sweepBindings(db); sweepTurnStateOrigins(db); }, 5 * 60 * 1000);
    t.unref?.(); timers.push(t);
  }
  const probeTimer = startProbeLoop(cfg, log, () => listAccounts(db).filter((a) => isHealthy(a)), (a) => models.preferredFor(a.id));
  if (probeTimer) timers.push(probeTimer);

  return {
    ctx, fastify, adminToken: admin.token,
    runEgressCheck,
    listen: async (port: number, host: string) => {
      await fastify.listen({ port, host });
      const addr = fastify.server.address();
      const actual = typeof addr === "object" && addr ? addr.port : port;
      return (host === "0.0.0.0" ? "127.0.0.1" : host) + ":" + actual;
    },
    close: async () => {
      for (const t of timers) clearInterval(t);
      try { await fastify.close(); } catch { /* ignore */ }
      runtimeLog.close();
      try { db.raw.close(); } catch { /* ignore */ }
    }
  };
}
