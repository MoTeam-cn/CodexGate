import { saveUsage, getAccount } from "#server/store/accounts.ts";
import { accountBearer } from "#server/pool/credentials.ts";
import { requestBuffer } from "#server/net/request.ts";
import { usageUrlForBase } from "#server/oauth.ts";
import { RL } from "#server/constants.ts";
import { lowerHeaders, nowSec } from "#server/utils.ts";
import type { Account, Config } from "#server/types.ts";
import type { Db } from "#server/store/db.ts";
import type { Logger } from "#server/logger.ts";

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function boolOrNull(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

export interface UsageWindow {
  usedPercent: number | null;
  windowSec: number | null;
  windowMin: number | null;
  resetAt: number | null;
  resetAfterSec: number | null;
}
export interface UsageSnapshotFull {
  email: string | null;
  accountId: string | null;
  userId: string | null;
  planType: string | null;
  allowed: boolean | null;
  limitReached: boolean | null;
  rateLimitReachedType: string | null;
  primary: UsageWindow;
  secondary: UsageWindow;
  credits: { hasCredits: boolean | null; unlimited: boolean | null; balance: number | null; overageLimitReached: boolean | null };
  spendControl: { reached: boolean | null; individualLimit: number | null };
  resetCredits: { availableCount: number | null; applicableAvailableCount: number | null };
  models: Array<{ name: string; available: boolean | null; availableAt: number | null; creditsWouldEnable: boolean | null }>;
  fetchedAt: number;
}

/** 按 /wham/usage 的真实结构解析（窗口用秒、余额可能是 null、模型可用性是字典） */
export function parseUsageSnapshot(j: any, now = nowSec()): UsageSnapshotFull {
  const win = (w: any): UsageWindow => {
    const used = numOrNull(w?.used_percent ?? w?.usedPercent);
    let windowSec = numOrNull(w?.limit_window_seconds ?? w?.window_seconds);
    const windowMin = numOrNull(w?.limit_window_minutes ?? w?.window_minutes);
    if (windowSec === null && windowMin !== null) windowSec = windowMin * 60;
    const resetAfterSec = numOrNull(w?.reset_after_seconds);
    let resetAt = numOrNull(w?.reset_at);
    if (!resetAt && resetAfterSec) resetAt = now + resetAfterSec;
    if (resetAt && resetAt > 1e12) resetAt = Math.floor(resetAt / 1000);
    return { usedPercent: used, windowSec, windowMin: windowSec === null ? null : Math.round(windowSec / 60), resetAt, resetAfterSec };
  };

  const modelUsage = j?.model_usage;
  const models: UsageSnapshotFull["models"] = [];
  if (modelUsage && typeof modelUsage === "object") {
    for (const [name, v] of Object.entries<any>(modelUsage)) {
      models.push({
        name,
        available: boolOrNull(v?.available),
        availableAt: numOrNull(v?.available_at),
        creditsWouldEnable: boolOrNull(v?.credits_would_enable)
      });
    }
  }

  return {
    email: typeof j?.email === "string" ? j.email : null,
    accountId: typeof j?.account_id === "string" ? j.account_id : null,
    userId: typeof j?.user_id === "string" ? j.user_id : null,
    planType: typeof j?.plan_type === "string" ? j.plan_type : null,
    allowed: boolOrNull(j?.rate_limit?.allowed),
    limitReached: boolOrNull(j?.rate_limit?.limit_reached),
    rateLimitReachedType: typeof j?.rate_limit_reached_type === "string" ? j.rate_limit_reached_type : null,
    primary: win(j?.rate_limit?.primary_window),
    secondary: win(j?.rate_limit?.secondary_window),
    credits: {
      hasCredits: boolOrNull(j?.credits?.has_credits),
      unlimited: boolOrNull(j?.credits?.unlimited),
      balance: numOrNull(j?.credits?.balance),
      overageLimitReached: boolOrNull(j?.credits?.overage_limit_reached)
    },
    spendControl: {
      reached: boolOrNull(j?.spend_control?.reached),
      individualLimit: numOrNull(j?.spend_control?.individual_limit)
    },
    resetCredits: {
      availableCount: numOrNull(j?.rate_limit_reset_credits?.available_count),
      applicableAvailableCount: numOrNull(j?.rate_limit_reset_credits?.applicable_available_count)
    },
    models,
    fetchedAt: now
  };
}

/** GET /wham/usage：订阅号的主(5h)/次(7d)窗口、credits、plan_type */
export async function fetchUsage(cfg: Config, account: Account): Promise<{ planType: string | null; full: UsageSnapshotFull; snapshot: any; raw: string }> {
  const url = usageUrlForBase(cfg.upstreamBase);
  const headers: Record<string, string> = {
    authorization: "Bearer " + accountBearer(account),
    accept: "application/json",
    "user-agent": cfg.fingerprintOriginator + "/" + cfg.fingerprintUaVersion
  };
  if (account.accountId) headers["chatgpt-account-id"] = account.accountId;
  const res = await requestBuffer(url, { cfg, headers, timeoutMs: 30000, maxBytes: 1024 * 1024 });
  const text = res.body.toString("utf8");
  if (res.status !== 200) {
    throw new Error("usage HTTP " + res.status + ": " + text.slice(0, 200));
  }
  const j = JSON.parse(text);
  const full = parseUsageSnapshot(j);
  return {
    planType: full.planType,
    full,
    raw: text.slice(0, 4000),
    snapshot: {
      primaryUsed: full.primary.usedPercent,
      primaryWindowMin: full.primary.windowMin,
      primaryResetAt: full.primary.resetAt,
      secondaryUsed: full.secondary.usedPercent,
      secondaryWindowMin: full.secondary.windowMin,
      secondaryResetAt: full.secondary.resetAt,
      creditsBalance: full.credits.balance === null ? "0" : String(full.credits.balance),
      creditsUnlimited: full.credits.unlimited,
      usageNorm: JSON.stringify(full)
    }
  };
}

export async function refreshAccountUsage(db: Db, cfg: Config, log: Logger, accountId: number): Promise<void> {
  const a = getAccount(db, accountId);
  if (!a) return;
  if (a.authMode !== "oauth") {
    saveUsage(db, a.id, { error: "API Key 账号没有用量接口，只能按响应头观测" });
    return;
  }
  try {
    const { planType, snapshot, raw } = await fetchUsage(cfg, a);
    saveUsage(db, a.id, { ...snapshot, raw, error: null });
    if (planType) db.raw.prepare("UPDATE accounts SET plan_type = ? WHERE id = ?").run(planType, a.id);
    log.debug("账号 " + a.id + " 用量已更新");
  } catch (e: any) {
    saveUsage(db, a.id, { error: e.message.slice(0, 300) });
    log.warn("账号 " + a.id + " 用量查询失败: " + e.message);
  }
}

/** 从推理响应头观测限流（每次请求都做，零成本） */
export function observeRateLimitHeaders(db: Db, accountId: number, headers: Record<string, string | string[] | undefined>): void {
  const lh = lowerHeaders(headers as Record<string, unknown>);
  const pick = (k: string) => {
    const v = lh[k];
    if (v === undefined) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const primaryUsed = pick(RL.primaryUsed);
  const secondaryUsed = pick(RL.secondaryUsed);
  const creditsUnlimitedRaw = lh[RL.creditsUnlimited];
  const snap: any = {};
  if (primaryUsed !== undefined) snap.primaryUsed = primaryUsed;
  const pw = pick(RL.primaryWindow);
  if (pw !== undefined) snap.primaryWindowMin = pw;
  const pr = pick(RL.primaryResetAt);
  if (pr !== undefined) snap.primaryResetAt = pr > 1e12 ? Math.floor(pr / 1000) : pr;
  if (secondaryUsed !== undefined) snap.secondaryUsed = secondaryUsed;
  const sw = pick(RL.secondaryWindow);
  if (sw !== undefined) snap.secondaryWindowMin = sw;
  const sr = pick(RL.secondaryResetAt);
  if (sr !== undefined) snap.secondaryResetAt = sr > 1e12 ? Math.floor(sr / 1000) : sr;
  if (lh[RL.creditsBalance] !== undefined) snap.creditsBalance = String(lh[RL.creditsBalance]);
  if (creditsUnlimitedRaw !== undefined) snap.creditsUnlimited = String(creditsUnlimitedRaw) === "true";
  if (Object.keys(snap).length) saveUsage(db, accountId, snap);
}
