import { listAccounts, isHealthy, getAccount } from "#server/store/accounts.ts";
import { bind, getBinding, touchBinding, unbind } from "#server/store/sticky.ts";
import { nowSec } from "#server/utils.ts";
import type { Account, Config, ReasoningConflict } from "#server/types.ts";
import type { Db } from "#server/store/db.ts";

const FOREIGN_PREFIXES = ["claude-", "deepseek-", "gemini-", "grok-", "glm-", "qwen", "kimi-", "moonshot-", "llama", "mistral-", "doubao-", "hunyuan-"];

export function isForeignModelForCodex(model: string): boolean {
  const m = model.toLowerCase().trim();
  if (!m) return false;
  const last = m.includes("/") ? m.slice(m.lastIndexOf("/") + 1) : m;
  return FOREIGN_PREFIXES.some((p) => last.startsWith(p));
}

export type PickOutcome = "sticky_hit" | "new" | "broken";

export interface PickResult {
  account: Account | null;
  outcome: PickOutcome;
  boundAccountId: number | null;
  /** 原本绑定了某号但不可用、本次换了号（调用方据此决定要不要剥 reasoning） */
  switchedFrom: number | null;
  reason: string;
}

/** 账号的协议白名单：空数组 = 什么都能干 */
export function accountAllowsProtocol(a: Account, protocol?: string): boolean {
  if (!protocol) return true;
  const list = a.protocols ?? [];
  return list.length === 0 || list.includes(protocol);
}

/** 号池调度：Key 绑定 → 会话粘性 → 加权轮询；粘性断裂按 reasoningConflict 处理 */
export class Scheduler {
  private db: Db;
  private cfg: Config;
  private rrIndex = new Map<string, number>();

  constructor(db: Db, cfg: Config) {
    this.db = db; this.cfg = cfg;
  }

  private conflictMode(keyMode: ReasoningConflict | null): ReasoningConflict {
    return keyMode ?? this.cfg.reasoningConflict;
  }

  pick(input: { sessionKey: string; kind: string; exclude: Set<number>; keyMode: ReasoningConflict | null; model: string; protocol?: string }): PickResult {
    let switched: number | null = null;
    if (this.cfg.reasoningConflict !== "off" && input.sessionKey) {
      const b = getBinding(this.db, input.sessionKey);
      if (b) {
        const bound = getAccount(this.db, b.accountId);
        const usable = bound && isHealthy(bound) && !input.exclude.has(bound.id);
        if (usable) {
          touchBinding(this.db, input.sessionKey, this.cfg.sessionStickyTtlSec);
          return { account: bound, outcome: "sticky_hit", boundAccountId: bound.id, switchedFrom: null, reason: "sticky" };
        }
        const mode = this.conflictMode(input.keyMode);
        if (mode === "strict") {
          return { account: null, outcome: "broken", boundAccountId: b.accountId, switchedFrom: b.accountId, reason: "绑定账号不可用（" + (bound ? bound.status : "已删除") + "）" };
        }
        unbind(this.db, input.sessionKey, "bound account unavailable: " + b.accountId);
        switched = b.accountId;
      }
    }

    const account = this.pickRoundRobin(input.exclude, input.model, input.protocol);
    if (!account) return { account: null, outcome: "new", boundAccountId: null, switchedFrom: null, reason: "no healthy account" };
    if (input.sessionKey && this.conflictMode(input.keyMode) !== "off") {
      bind(this.db, input.sessionKey, account.id, input.kind, this.cfg.sessionStickyTtlSec, "scheduler");
    }
    return { account, outcome: "new", boundAccountId: null, switchedFrom: switched, reason: "round_robin" };
  }

  private pickRoundRobin(exclude: Set<number>, model: string, protocol?: string): Account | null {
    const now = nowSec();
    const healthy = listAccounts(this.db).filter(
      (a) => isHealthy(a, now) && !exclude.has(a.id) && accountAllowsProtocol(a, protocol)
    );
    if (!healthy.length) return null;
    const foreign = isForeignModelForCodex(model);
    const candidates = foreign ? healthy.filter((a) => a.authMode === "api_key") : healthy;
    const pool = candidates.length ? candidates : healthy;

    const slots: number[] = [];
    for (const a of pool) for (let i = 0; i < Math.max(1, a.weight); i++) slots.push(a.id);
    if (!slots.length) return null;
    const key = "pool";
    const idx = (this.rrIndex.get(key) ?? 0) % slots.length;
    this.rrIndex.set(key, (idx + 1) % slots.length);
    const id = slots[idx]!;
    return pool.find((a) => a.id === id) ?? pool[0]!;
  }

  /**
   * 失败汇报：冷却 / 封印 / 直接标记。
   *
   * 单位约定（血泪教训，别再混）：
   *   - seal    的 seconds 是**绝对时间戳**（封印到什么时候，来自 sealUntil()）
   *   - cooldown 的 seconds 是**相对秒数**（冷却多久，来自 cooldownSeconds()）；
   *     这里统一加 nowSec()。以前调用方传的是 nowSec()+secs，这里又加一次 nowSec()，
   *     冷却截止时间直接变成"公元 2083 年"，账号等于被永久拉黑。
   */
  report(accountId: number, kind: string, seconds: number, reason: string): void {
    const { cooldownAccount, sealAccount, setAccountStatus, recordError } = requireAccounts();
    if (kind === "seal") sealAccount(this.db, accountId, seconds, reason);
    else if (kind === "disable") setAccountStatus(this.db, accountId, "disabled", reason);
    else { cooldownAccount(this.db, accountId, nowSec() + Math.max(0, seconds), reason); recordError(this.db, accountId, reason); }
  }
}

/** 避免循环依赖：accounts 模块的方法在这里懒引用 */
function requireAccounts() {
  return {
    cooldownAccount: (db: Db, id: number, until: number, reason: string) => {
      db.raw.prepare("UPDATE accounts SET cooldown_until = ?, last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ?")
        .run(until, reason.slice(0, 500), nowSec(), nowSec(), id);
    },
    sealAccount: (db: Db, id: number, until: number, reason: string) => {
      db.raw.prepare("UPDATE accounts SET status = 'exhausted', exhausted_until = ?, disabled_reason = ?, last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ?")
        .run(until, reason.slice(0, 500), reason.slice(0, 500), nowSec(), nowSec(), id);
    },
    setAccountStatus: (db: Db, id: number, status: string, reason: string) => {
      db.raw.prepare("UPDATE accounts SET status = ?, disabled_reason = ?, updated_at = ? WHERE id = ?")
        .run(status, reason.slice(0, 500), nowSec(), id);
    },
    recordError: (db: Db, id: number, reason: string) => {
      db.raw.prepare("UPDATE accounts SET last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ?")
        .run(reason.slice(0, 500), nowSec(), nowSec(), id);
    }
  };
}
