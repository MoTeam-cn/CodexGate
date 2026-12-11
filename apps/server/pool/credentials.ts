import { getAccount, updateAccountTokens, recordError, setAccountStatus } from "#server/store/accounts.ts";
import { refreshAccessToken, parseIdToken } from "#server/oauth.ts";
import { jwtExp, nowSec } from "#server/utils.ts";
import type { Account, Config } from "#server/types.ts";
import type { Db } from "#server/store/db.ts";
import type { Logger } from "#server/logger.ts";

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
  const refreshable = a.authMode === "oauth" && !!a.refreshToken;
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

/**
 * 令牌发放器：proactive 刷新（JWT 剩余不足 lead 秒）+ 并发去重。
 * 同一账号并发触发刷新只会真的刷一次。
 */
export class CredentialManager {
  private inflight = new Map<number, Promise<Account>>();
  private db: Db;
  private cfg: Config;
  private log: Logger;

  constructor(db: Db, cfg: Config, log: Logger) {
    this.db = db; this.cfg = cfg; this.log = log;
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
    if (existing) return existing;
    const p = this.refreshIfNeeded(accountId).finally(() => this.inflight.delete(accountId));
    this.inflight.set(accountId, p);
    return p;
  }

  private async refreshIfNeeded(accountId: number): Promise<Account> {
    const a = getAccount(this.db, accountId);
    if (!a) throw new Error("account not found: " + accountId);
    if (!this.needsRefresh(a)) return a;
    try {
      const set = await refreshAccessToken(this.cfg, a.refreshToken!, "proactive_expiry");
      updateAccountTokens(this.db, a.id, {
        accessToken: set.accessToken,
        refreshToken: set.refreshToken ?? undefined,
        idToken: set.idToken ?? undefined
      });
      const info = parseIdToken(set.idToken);
      if (info.planType) {
        this.db.raw.prepare("UPDATE accounts SET plan_type = ? WHERE id = ?").run(info.planType, a.id);
      }
      this.log.info("账号 " + a.id + " 令牌已刷新");
      return getAccount(this.db, a.id) ?? a;
    } catch (e: any) {
      this.onRefreshFailure(a, e);
      throw e;
    }
  }

  /**
   * 刷新失败的处理分两种：
   *   - refresh_token 已经死了（invalid_grant / revoked）：标成 error，别再拿它打接口，
   *     面板上提示"需要重新登录"，重新登录同一账号会自动覆盖回来
   *   - 网络抖动这类临时错误：只记错误，等下一次巡检再试
   */
  private onRefreshFailure(a: Account, e: any): void {
    const msg = String(e?.message ?? e);
    recordError(this.db, a.id, "refresh: " + msg);
    const dead = /invalid_grant|invalid_token|revoked|expired_token|refresh_token_reused/i.test(msg);
    if (dead) {
      setAccountStatus(this.db, a.id, "error", "refresh_token 已失效，需要重新登录该账号");
      this.log.error("账号 " + a.id + " 的 refresh_token 已失效，已标记为异常（重新登录可恢复）");
      return;
    }
    this.log.warn("账号 " + a.id + " 刷新失败（稍后自动重试）: " + msg);
  }

  /** 401 之后强制刷新一次（跳过 lead 判断） */
  async forceRefresh(accountId: number): Promise<Account> {
    const a = getAccount(this.db, accountId);
    if (!a || a.authMode === "api_key" || !a.refreshToken) throw new Error("account cannot refresh");
    try {
      const set = await refreshAccessToken(this.cfg, a.refreshToken, "unauthorized_recovery");
      updateAccountTokens(this.db, a.id, {
        accessToken: set.accessToken,
        refreshToken: set.refreshToken ?? undefined,
        idToken: set.idToken ?? undefined
      });
      /* 之前因为 refresh 失败被标 error 的，刷成功就恢复 */
      if (a.status === "error") setAccountStatus(this.db, a.id, "active", null);
      return getAccount(this.db, a.id) ?? a;
    } catch (e: any) {
      this.onRefreshFailure(a, e);
      throw e;
    }
  }
}
