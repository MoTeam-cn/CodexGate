import { getAccount, updateAccountTokens, recordError, setAccountStatus, claimRefreshLease, releaseRefreshLease } from "#server/store/accounts.ts";
import { refreshAccessToken, parseIdToken, isDeadRefreshError, type TokenSet } from "#server/oauth.ts";
import { jwtExp, nowSec } from "#server/utils.ts";
import type { Account, Config } from "#server/types.ts";
import type { Db } from "#server/store/db.ts";
import type { Logger } from "#server/logger.ts";

/** refresh_token 已失效时写进 disabled_reason 的固定文案；巡检/按钮/用量查询都靠它认死号 */
export const REFRESH_DEAD_REASON = "refresh_token 已失效，需要重新登录该账号";

/** 账号是不是已经被判定为 refresh_token 永久失效（只能重新登录恢复） */
export function isRefreshDeadAccount(a: Pick<Account, "status" | "disabledReason">): boolean {
  return a.status === "error" && !!a.disabledReason && a.disabledReason.includes("refresh_token 已失效");
}

/**
 * 令牌健康快照（面板显示用）。
 *   ok        还能用一阵
 *   expiring  快过期了（服务端会在 lead 秒内自动刷）
 *   expired   access_token 已过期
 *   static    没有刷新能力（API Key 账号、或没有 refresh_token）
 */
export type TokenState = "ok" | "expiring" | "expired" | "static";

export interface TokenInfo {
  state: TokenState;
  /** access_token 过期时间（秒），拿不到 exp 就是 null */
  expiresAt: number | null;
  /** 距离过期还有多少秒（负数=已过期） */
  secondsLeft: number | null;
  refreshable: boolean;
  /** 上次刷新时间（秒） */
  lastRefresh: number;
}

export function tokenInfo(a: Account, leadSec = 300, now = nowSec()): TokenInfo {
  /* refresh_token 已死的账号标成不可刷新：面板按钮置灰，提示去重新登录 */
  const refreshable = a.authMode === "oauth" && !!a.refreshToken && !isRefreshDeadAccount(a);
  if (a.authMode === "api_key" || !a.accessToken) {
    return { state: "static", expiresAt: null, secondsLeft: null, refreshable, lastRefresh: a.lastRefresh };
  }
  const exp = jwtExp(a.accessToken);
  if (!exp) return { state: refreshable ? "ok" : "static", expiresAt: null, secondsLeft: null, refreshable, lastRefresh: a.lastRefresh };
  const left = exp - now;
  const state: TokenState = left <= 0 ? "expired" : left <= leadSec ? "expiring" : "ok";
  return { state, expiresAt: exp, secondsLeft: left, refreshable, lastRefresh: a.lastRefresh };
}

export function accountBearer(a: Account): string {
  if (a.authMode === "api_key") return a.apiKey ?? "";
  return a.accessToken ?? "";
}

export type RefreshTokenFn = (cfg: Config, refreshToken: string, reason?: string) => Promise<TokenSet>;

/**
 * 令牌发放器：proactive 刷新（JWT 剩余不足 lead 秒）+ 并发去重。
 * 同一账号并发触发刷新只会真的刷一次：
 *   - 进程内：inflight Map（ensure 与 forceRefresh 共用）
 *   - 跨实例共享 DB：accounts.inflight 列当刷新租约（存到期时间），抢不到就等别人把新令牌写回来
 * 注意：OpenAI 的 refresh_token 是轮换的，两个并发刷新里后到的那次会拿到
 * invalid_refresh_token / refresh_token_reused，严重时整族失效，所以必须只让一个去换。
 */
export class CredentialManager {
  private inflight = new Map<number, { promise: Promise<Account>; force: boolean }>();
  private db: Db;
  private cfg: Config;
  private log: Logger;
  private refreshFn: RefreshTokenFn;

  constructor(db: Db, cfg: Config, log: Logger, refreshFn: RefreshTokenFn = refreshAccessToken) {
    this.db = db; this.cfg = cfg; this.log = log; this.refreshFn = refreshFn;
  }

  needsRefresh(a: Account): boolean {
    if (a.authMode === "api_key") return false;
    if (!a.refreshToken) return false;
    const exp = a.accessToken ? jwtExp(a.accessToken) : null;
    if (exp) return exp - nowSec() <= this.cfg.tokenRefreshLeadSec;
    return nowSec() - a.lastRefresh > 8 * 86400;
  }

  async ensure(accountId: number): Promise<Account> {
    const existing = this.inflight.get(accountId);
    if (existing) return existing.promise;
    return this.start(accountId, false);
  }

  private start(accountId: number, force: boolean): Promise<Account> {
    const existing = this.inflight.get(accountId);
    if (existing) return existing.promise;
    const p = this.performRefresh(accountId, force).finally(() => {
      const cur = this.inflight.get(accountId);
      if (cur && cur.promise === p) this.inflight.delete(accountId);
    });
    this.inflight.set(accountId, { promise: p, force });
    return p;
  }

  private async performRefresh(accountId: number, force: boolean): Promise<Account> {
    const initial = getAccount(this.db, accountId);
    if (!initial) throw new Error("account not found: " + accountId);
    const refreshable = initial.authMode === "oauth" && !!initial.refreshToken;
    if (force) {
      /* 强制刷新只对可刷新的 OAuth 账号有意义 */
      if (!refreshable) throw new Error("account cannot refresh");
    } else {
      /* ensure：API Key / 没有 refresh_token / 还没到刷新时机，都原样返回 */
      if (!refreshable || !this.needsRefresh(initial)) return initial;
    }
    if (isRefreshDeadAccount(initial)) throw this.deadAccountError(initial);

    /* 抢不到 DB 租约时等另一个实例刷完；租约释放了但令牌没变（对方失败）就再抢一次自己刷 */
    const deadline = Date.now() + 25_000;
    for (let attempt = 0; attempt < 2; attempt++) {
      const snapshot = getAccount(this.db, accountId) ?? initial;
      if (isRefreshDeadAccount(snapshot)) throw this.deadAccountError(snapshot);
      if (!force && !this.needsRefresh(snapshot)) return snapshot;
      /* force：如果在我们拿快照之后别人已经刷过，直接用新令牌，别再换一次 */
      if (force && snapshot.lastRefresh > initial.lastRefresh) return snapshot;

      if (claimRefreshLease(this.db, snapshot.id)) {
        try {
          const cur = getAccount(this.db, snapshot.id) ?? snapshot;
          if (isRefreshDeadAccount(cur)) throw this.deadAccountError(cur);
          /* 拿到租约再读一次：如果是另一个实例刚刷完（lastRefresh 前进了），直接复用，别再换一次票 */
          if (force && cur.lastRefresh > initial.lastRefresh) return cur;
          if (!force && !this.needsRefresh(cur)) return cur;
          const set = await this.refreshFn(this.cfg, cur.refreshToken!, force ? "unauthorized_recovery" : "proactive_expiry");
          updateAccountTokens(this.db, cur.id, {
            accessToken: set.accessToken,
            refreshToken: set.refreshToken ?? undefined,
            idToken: set.idToken ?? undefined
          });
          const info = parseIdToken(set.idToken);
          if (info.planType) {
            this.db.raw.prepare("UPDATE accounts SET plan_type = ? WHERE id = ?").run(info.planType, cur.id);
          }
          this.log.info("账号 " + cur.id + " 令牌已刷新");
          return getAccount(this.db, cur.id) ?? cur;
        } catch (e: any) {
          this.onRefreshFailure(snapshot, e);
          throw e;
        } finally {
          releaseRefreshLease(this.db, snapshot.id);
        }
      }

      const waited = await this.waitForFresh(snapshot, deadline);
      if (waited) return waited;
    }
    throw new Error("账号 " + accountId + " 的令牌刷新被占用（另一个实例正在刷新），请稍后重试");
  }

  /** 等另一个实例/进程把新令牌写回账号；返回 null = 租约释放但令牌没变（对方可能失败） */
  private async waitForFresh(snapshot: Account, deadline: number): Promise<Account | null> {
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      const cur = getAccount(this.db, snapshot.id);
      if (!cur) return null;
      if (isRefreshDeadAccount(cur)) throw this.deadAccountError(cur);
      if (cur.accessToken !== snapshot.accessToken || cur.lastRefresh > snapshot.lastRefresh) return cur;
      if (cur.inflight === 0) return null;
    }
    return null;
  }

  private deadAccountError(a: Account): Error {
    const err = new Error("账号 " + a.id + " 的 refresh_token 已失效，需要重新登录该账号") as any;
    err.oauthCode = "invalid_refresh_token";
    err.code = "refresh_token_dead";
    return err;
  }

  /**
   * 刷新失败的处理分两种：
   *   - refresh_token 已经死了（invalid_refresh_token / token_revoked / invalid_grant ...）：
   *     标成 error，别再拿它打接口，面板上提示"需要重新登录"；重新登录同一账号会自动覆盖回来
   *   - 网络抖动、5xx 这类临时错误：只记错误，等下一次巡检再试
   */
  private onRefreshFailure(a: Account, e: any): void {
    const msg = String(e?.message ?? e);
    recordError(this.db, a.id, "refresh: " + msg);
    if (isDeadRefreshError(e)) {
      setAccountStatus(this.db, a.id, "error", REFRESH_DEAD_REASON);
      const code = e?.oauthCode ? "（" + String(e.oauthCode) + "）" : "";
      this.log.error("账号 " + a.id + " 的 refresh_token 已失效" + code + "，已停止自动刷新并标记为异常；重新登录该账号可恢复: " + msg);
      return;
    }
    this.log.warn("账号 " + a.id + " 令牌刷新失败（临时错误，稍后自动重试）: " + msg);
  }

  /**
   * 401 之后强制刷新一次（跳过 lead 判断）。
   * 同样走 inflight 去重：如果 ensure/另一个 forceRefresh 正在刷，直接等它那一次的结果。
   * 账号已被判定 refresh_token 失效时不再发请求（重新登录/重新填 refresh_token 才能恢复）。
   */
  async forceRefresh(accountId: number): Promise<Account> {
    const a = getAccount(this.db, accountId);
    if (!a) throw new Error("account not found: " + accountId);
    if (a.authMode === "api_key" || !a.refreshToken) throw new Error("account cannot refresh");
    if (isRefreshDeadAccount(a)) throw this.deadAccountError(a);
    const existing = this.inflight.get(accountId);
    if (existing) {
      if (existing.force) return existing.promise;
      try {
        const after = await existing.promise;
        if (after && after.accessToken !== a.accessToken) return after;
      } catch { /* 前一次刷新失败：继续走强制刷新（若已判死号会在 performRefresh 里直接拒绝） */ }
    }
    return this.start(accountId, true);
  }
}

/**
 * 按 DB 复用同一个 CredentialManager：app、用量轮询、面板手动刷新都拿到同一份 inflight 去重表。
 * 不同 DATA_DIR 的实例各自一份（跨实例靠 DB 租约，不靠这个 WeakMap）。
 */
const managers = new WeakMap<Db, CredentialManager>();

export function getCredentialManager(db: Db, cfg: Config, log: Logger): CredentialManager {
  let m = managers.get(db);
  if (!m) {
    m = new CredentialManager(db, cfg, log);
    managers.set(db, m);
  }
  return m;
}
