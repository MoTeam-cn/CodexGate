import { getAccount, updateAccountTokens, recordError } from "../store/accounts.ts";
import { refreshAccessToken, parseIdToken } from "../oauth.ts";
import { jwtExp, nowSec } from "../utils.ts";
import type { Account, Config } from "../types.ts";
import type { Db } from "../store/db.ts";
import type { Logger } from "../logger.ts";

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
      recordError(this.db, a.id, "refresh: " + e.message);
      this.log.warn("账号 " + a.id + " 刷新失败: " + e.message);
      throw e;
    }
  }

  /** 401 之后强制刷新一次（跳过 lead 判断） */
  async forceRefresh(accountId: number): Promise<Account> {
    const a = getAccount(this.db, accountId);
    if (!a || a.authMode === "api_key" || !a.refreshToken) throw new Error("account cannot refresh");
    const set = await refreshAccessToken(this.cfg, a.refreshToken, "unauthorized_recovery");
    updateAccountTokens(this.db, a.id, {
      accessToken: set.accessToken,
      refreshToken: set.refreshToken ?? undefined,
      idToken: set.idToken ?? undefined
    });
    return getAccount(this.db, a.id) ?? a;
  }
}
