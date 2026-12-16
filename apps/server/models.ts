import { modelsUrlForBase } from "#server/oauth.ts";
import { requestBuffer } from "#server/net/request.ts";
import { accountBearer } from "#server/pool/credentials.ts";
import { loadModelSnapshot, saveModelSnapshot } from "#server/store/settings.ts";
import { listAccounts, isHealthy } from "#server/store/accounts.ts";
import { listAccountModels, loadAccountModels, saveAccountModels } from "#server/store/models.ts";
import { normalizeModelName } from "#server/audit/model-audit.ts";
import { buildPublicModelList, fastAliasOf, resolveFastAlias } from "#server/fast.ts";
import { nowSec } from "#server/utils.ts";
import type { Account, Config } from "#server/types.ts";
import type { Db } from "#server/store/db.ts";
import type { Logger } from "#server/logger.ts";

const TTL_SEC = 6 * 3600;

export interface ModelEntry {
  slug: string;
  displayName: string;
  contextWindow: number;
  maxContextWindow: number;
  autoCompactTokenLimit: number;
  effectivePercent: number;
  raw: any;
}

/**
 * 模型目录：**按账号**拉 /models?client_version=xx（不同套餐可见模型不同），
 * 同时维护一份全局并集给 /v1/models 用。没有"默认模型"配置项 ——
 * 选哪个模型一律由"该账号实际返回的列表"决定。
 */
export class ModelsService {
  private db: Db;
  private cfg: Config;
  private log: Logger;
  private cache = new Map<number, { fetchedAt: number; entries: ModelEntry[] }>();

  constructor(db: Db, cfg: Config, log: Logger) {
    this.db = db; this.cfg = cfg; this.log = log;
  }

  private parse(body: string): ModelEntry[] {
    try {
      const j = JSON.parse(body);
      const arr = Array.isArray(j?.models) ? j.models : Array.isArray(j?.data) ? j.data : [];
      return arr.map((m: any) => {
        const cw = Number(m?.context_window ?? 0) || 0;
        return {
          slug: String(m?.slug ?? m?.id ?? ""),
          displayName: String(m?.display_name ?? m?.slug ?? m?.id ?? ""),
          contextWindow: cw,
          maxContextWindow: Number(m?.max_context_window ?? 0) || cw,
          autoCompactTokenLimit: Number(m?.auto_compact_token_limit ?? 0) || Math.floor(cw * 0.9),
          effectivePercent: Number(m?.effective_context_window_percent ?? 0) || 95,
          raw: m
        };
      }).filter((m: ModelEntry) => m.slug && !this.cfg.modelDisabled.includes(m.slug));
    } catch {
      return [];
    }
  }

  /** 某个账号自己的模型列表（缓存 → 库） */
  entriesFor(accountId: number): ModelEntry[] {
    const cached = this.cache.get(accountId);
    if (cached) return cached.entries;
    const snap = loadAccountModels(this.db, accountId);
    if (!snap) return [];
    const entries = this.parse(snap.body);
    this.cache.set(accountId, { fetchedAt: snap.fetchedAt, entries });
    return entries;
  }

  fetchedAtFor(accountId: number): number {
    return loadAccountModels(this.db, accountId)?.fetchedAt ?? 0;
  }

  isStaleFor(accountId: number): boolean {
    const at = this.fetchedAtFor(accountId);
    return !at || nowSec() - at > TTL_SEC;
  }

  slugsFor(accountId: number): string[] {
    return this.entriesFor(accountId).map((m) => m.slug);
  }

  /** 该账号的首选模型：优先带 codex 字样的，其次列表第一个（没有就空字符串） */
  preferredFor(accountId: number): string {
    const list = this.entriesFor(accountId);
    if (!list.length) return this.firstSlug();
    const codex = list.find((m) => /codex/i.test(m.slug));
    return (codex ?? list[0]).slug;
  }

  /** 全站并集（/v1/models、上下文守卫、无账号上下文时的兜底） */
  unionEntries(): ModelEntry[] {
    const byslug = new Map<string, ModelEntry>();
    for (const snap of listAccountModels(this.db)) {
      for (const e of this.parse(snap.body)) {
        const prev = byslug.get(e.slug);
        if (!prev || (e.contextWindow ?? 0) > (prev.contextWindow ?? 0)) byslug.set(e.slug, e);
      }
    }
    if (!byslug.size) {
      const global = loadModelSnapshot(this.db);
      if (global) for (const e of this.parse(global.body)) byslug.set(e.slug, e);
    }
    return [...byslug.values()];
  }

  slugs(): string[] {
    return this.unionEntries().map((m) => m.slug);
  }

  firstSlug(): string {
    return this.unionEntries()[0]?.slug ?? "";
  }

  etag(): string | null {
    return loadModelSnapshot(this.db)?.etag ?? null;
  }

  rawBody(): string | null {
    return loadModelSnapshot(this.db)?.body ?? null;
  }

  fetchedAt(): number {
    return loadModelSnapshot(this.db)?.fetchedAt ?? 0;
  }

  isStale(): boolean {
    return nowSec() - this.fetchedAt() > TTL_SEC;
  }

  private findModel(model: string, accountId?: number): ModelEntry | null {
    const pool = accountId ? this.entriesFor(accountId) : this.unionEntries();
    const list = pool.length ? pool : this.unionEntries();
    if (!list.length) return null;
    const norm = normalizeModelName(model);
    return list.find((m) => m.slug === model)
      ?? list.find((m) => normalizeModelName(m.slug) === norm)
      ?? list.find((m) => norm && normalizeModelName(m.slug).includes(norm))
      ?? null;
  }

  /** 可用上下文窗口（有效百分比折算后，用于 CONTEXT_GUARD），优先按账号查 */
  limitFor(model: string, accountId?: number): number {
    const hit = this.findModel(model, accountId);
    if (!hit || !hit.contextWindow) return 0;
    const usable = Math.floor(hit.contextWindow * (hit.effectivePercent / 100));
    return usable > 0 ? usable : hit.contextWindow;
  }

  /**
   * 上下文守卫用三件套：原始窗口 / 可用窗口 / 客户端自动压缩阈值。
   * codex 的自动压缩阈值默认是窗口的 90%（auto_compact_token_limit，缺省 cw*0.9）；
   * 守卫的拦截预算必须不低于它，否则会抢在 codex 自己压缩之前返回 400，
   * codex 收到 context_length_exceeded 会把线程标成"上下文已满"（set_total_tokens_full）并钉死。
   */
  guardContextFor(model: string, accountId?: number): { window: number; usable: number; autoCompact: number } {
    const hit = this.findModel(model, accountId);
    if (!hit || !hit.contextWindow) return { window: 0, usable: 0, autoCompact: 0 };
    const window = hit.contextWindow;
    const usable = Math.floor(window * (hit.effectivePercent / 100)) || window;
    const autoCompact = hit.autoCompactTokenLimit > 0
      ? Math.min(hit.autoCompactTokenLimit, window)
      : Math.floor(window * 0.9);
    return { window, usable, autoCompact };
  }

  /**
   * `<model>-fast` 虚拟模型 ID → 真实基础模型 slug；不是别名 / 基础模型不支持 Fast → null。
   * 基础模型被 MODEL_DISABLED 隐藏时也返回基础名，让路由按"模型已被网关隐藏"回 404（而不是 503）。
   */
  fastBaseFor(model: string): string | null {
    const hit = resolveFastAlias(model, this.unionEntries());
    if (hit) return hit.base.slug;
    const aliasBase = fastAliasOf(model);
    if (aliasBase && this.cfg.modelDisabled.includes(aliasBase)) return aliasBase;
    return null;
  }

  /** 对外 /v1/models：codex 形状（models[]）与 OpenAI 形状（data[]）同时给，带 `-fast` 虚拟模型 */
  publicList(): any {
    return buildPublicModelList(this.unionEntries(), this.cfg.modelDisabled, nowSec());
  }

  /** 面板用：某账号的模型清单（含上下文窗口） */
  listForPanel(accountId?: number): {
    models: Array<{
      slug: string; displayName: string;
      contextWindow: number; maxContextWindow: number;
      autoCompactTokenLimit: number; effectivePercent: number;
      reasoning: string[];
    }>;
    fetchedAt: number;
    source: string;
  } {
    const shape = (m: ModelEntry) => ({
      slug: m.slug,
      displayName: m.displayName,
      contextWindow: m.contextWindow,
      maxContextWindow: m.maxContextWindow,
      autoCompactTokenLimit: m.autoCompactTokenLimit,
      effectivePercent: m.effectivePercent,
      reasoning: Array.isArray(m.raw?.supported_reasoning_levels)
        ? m.raw.supported_reasoning_levels.map((r: any) => String(r?.effort ?? r)).filter(Boolean)
        : []
    });
    if (accountId) {
      const list = this.entriesFor(accountId);
      return {
        models: list.map(shape),
        fetchedAt: this.fetchedAtFor(accountId),
        source: list.length ? "account" : "empty"
      };
    }
    return {
      models: this.unionEntries().map(shape),
      fetchedAt: this.fetchedAt(),
      source: "union"
    };
  }

  /** 拉某个账号的模型列表 */
  async refreshAccount(accountId: number, force = false): Promise<{ ok: boolean; count: number; message: string; tookMs: number }> {
    const account = listAccounts(this.db).find((a) => a.id === accountId);
    if (!account) return { ok: false, count: 0, message: "账号不存在" };
    const t0 = Date.now();
    if (!force && !this.isStaleFor(accountId)) {
      return { ok: true, count: this.entriesFor(accountId).length, message: "缓存仍然新鲜", tookMs: 0 };
    }
    try {
      const headers: Record<string, string> = {
        authorization: "Bearer " + accountBearer(account),
        accept: "application/json",
        "user-agent": this.cfg.fingerprintOriginator + "/" + this.cfg.fingerprintUaVersion,
        originator: this.cfg.fingerprintOriginator
      };
      if (account.accountId) headers["chatgpt-account-id"] = account.accountId;
      const prev = loadAccountModels(this.db, accountId);
      if (prev?.etag) headers["if-none-match"] = prev.etag;
      const res = await requestBuffer(modelsUrlForBase(this.cfg.upstreamBase, this.cfg.fingerprintUaVersion), {
        cfg: this.cfg, headers, timeoutMs: 30000, maxBytes: 4 * 1024 * 1024
      });
      if (res.status === 304) return { ok: true, count: this.entriesFor(accountId).length, message: "上游 304，沿用缓存", tookMs: Date.now() - t0 };
      if (res.status !== 200) {
        return { ok: false, count: 0, message: "上游 /models 返回 HTTP " + res.status + "：" + res.body.toString("utf8").slice(0, 120), tookMs: Date.now() - t0 };
      }
      const body = res.body.toString("utf8");
      saveAccountModels(this.db, accountId, body, headerEtag(res.headers));
      saveModelSnapshot(this.db, { body, etag: headerEtag(res.headers), fetchedAt: nowSec(), accountId });
      const entries = this.parse(body);
      this.cache.set(accountId, { fetchedAt: nowSec(), entries });
      const took = Date.now() - t0;
      this.log.info("账号 #" + accountId + " 模型目录已更新：" + entries.length + " 个（" + took + "ms）");
      return { ok: true, count: entries.length, message: "已更新", tookMs: took };
    } catch (e: any) {
      const took = Date.now() - t0;
      this.log.warn("账号 #" + accountId + " 模型目录拉取失败（" + took + "ms）: " + e.message);
      return { ok: false, count: this.entriesFor(accountId).length, message: e.message, tookMs: took };
    }
  }

  /** 全量刷新：每个健康账号各拉一次（最多 5 个，避免启动时打爆上游） */
  async refresh(force = false): Promise<{ ok: boolean; count: number; message: string; tookMs: number }> {
    const accounts = listAccounts(this.db).filter((a) => isHealthy(a)).slice(0, 5);
    const t0 = Date.now();
    if (!accounts.length) return { ok: false, count: 0, message: "号池里没有可用账号，无法拉取模型目录", tookMs: 0 };
    /* 并发拉取：串行 5 个账号就是 5 倍等待，这里一次性发出去 */
    const results = await Promise.all(accounts.map((a) => this.refreshAccount(a.id, force)));
    let okCount = 0;
    let lastMsg = "";
    for (const r of results) {
      if (r.ok) okCount++;
      lastMsg = r.message;
    }
    const total = this.slugs().length;
    return {
      ok: okCount > 0, count: total,
      message: okCount ? okCount + " 个账号已更新，共 " + total + " 个模型" : lastMsg,
      tookMs: Date.now() - t0
    };
  }
}

function headerEtag(h: Record<string, string | string[] | undefined>): string | null {
  const v = h["etag"];
  if (!v) return null;
  return Array.isArray(v) ? v[0]! : v;
}
