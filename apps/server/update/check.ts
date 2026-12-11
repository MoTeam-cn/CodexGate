import { requestBuffer } from "#server/net/request.ts";
import { VERSION } from "#server/version.ts";
import type { Config } from "#server/types.ts";

/**
 * 更新检查（服务端版本）。
 *
 * 为什么需要服务端也查一遍：国内直连 api.github.com 经常不通，浏览器侧就会一直"检查失败"。
 * 这里用网关自己的出口（可选走 upstreamProxy）去问，配置镜像源后连不通 GitHub 也能查。
 *
 * 三层缓存：
 *   1. 前端 localStorage（6 小时）
 *   2. 这里：进程内按 (repo, apiBase) 缓存 updateCacheSec 秒（默认 6 小时），force 可绕过
 *   3. GitHub 自己的 CDN
 */
export interface UpdateResult {
  ok: boolean;
  /** 后端版本（对比基准） */
  current: string;
  latest: string | null;
  tag: string | null;
  url: string | null;
  publishedAt: string | null;
  notes: string | null;
  error: string | null;
  /** 检查时间（毫秒） */
  checkedAt: number;
  /** 实际用的数据源，方便排查"为什么查不到" */
  source: { repo: string; apiBase: string; viaProxy: boolean };
  /** 是否来自服务端缓存 */
  cached: boolean;
}

interface CacheEntry { at: number; result: UpdateResult }
const cache = new Map<string, CacheEntry>();

/**
 * 从 tag 里抠出版本号：v0.4.0 / codexgate-v0.5.1 / rust-v0.172.0 都能取出 0.172.0。
 * 抠不出来就返回 null（当作"拿不到版本"，绝不瞎猜）。
 */
function normalizeVersion(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const m = s.match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  if (m) return m[1];
  const bare = s.replace(/^v/i, "");
  return /^\d+\.\d+/.test(bare) ? bare : null;
}

async function getJson(cfg: Config, url: string, timeoutMs = 10000): Promise<{ status: number; json: any }> {
  /* updateUseProxy=false 时用一份清空代理的配置走直连 */
  const eff: Config = cfg.updateUseProxy ? cfg : { ...cfg, upstreamProxy: "" };
  const res = await requestBuffer(url, {
    cfg: eff,
    method: "GET",
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "codexgate/" + VERSION + " (update-check)"
    },
    timeoutMs,
    maxBytes: 512 * 1024
  });
  let json: any = null;
  try {
    json = JSON.parse(res.body.toString("utf8"));
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

/** 查一次（带进程内缓存）。force=true 绕过缓存。 */
export async function checkUpdate(cfg: Config, force = false): Promise<UpdateResult> {
  const repo = cfg.updateRepo;
  const apiBase = cfg.updateApiBase;
  const key = repo + "@" + apiBase;
  const now = Date.now();

  const hit = cache.get(key);
  if (!force && hit && now - hit.at < Math.max(30, cfg.updateCacheSec) * 1000) {
    return { ...hit.result, cached: true, checkedAt: hit.at };
  }

  const source = { repo, apiBase, viaProxy: cfg.updateUseProxy && !!cfg.upstreamProxy };

  const finish = (r: Omit<UpdateResult, "current" | "checkedAt" | "cached">): UpdateResult => {
    const result: UpdateResult = { ...r, current: VERSION, checkedAt: now, source, cached: false };
    cache.set(key, { at: now, result });
    return result;
  };

  try {
    const rel = await getJson(cfg, apiBase + "/repos/" + repo + "/releases/latest");
    if (rel.status === 200 && rel.json) {
      return finish({
        ok: true,
        latest: normalizeVersion(rel.json.tag_name ?? rel.json.name),
        tag: rel.json.tag_name ?? null,
        url: rel.json.html_url ?? "https://github.com/" + repo + "/releases",
        publishedAt: rel.json.published_at ?? null,
        notes: typeof rel.json.body === "string" ? rel.json.body.slice(0, 1200) : null,
        error: null
      });
    }

    if (rel.status === 404) {
      /* 没有 Release：退一步看 tag（私有仓库这里同样 404，要靠 token 或改公开镜像） */
      const tags = await getJson(cfg, apiBase + "/repos/" + repo + "/tags?per_page=1");
      if (tags.status === 200 && Array.isArray(tags.json) && tags.json[0]?.name) {
        return finish({
          ok: true,
          latest: normalizeVersion(tags.json[0].name),
          tag: tags.json[0].name,
          url: "https://github.com/" + repo + "/releases",
          publishedAt: null,
          notes: null,
          error: null
        });
      }
      return finish({
        ok: false, latest: null, tag: null, url: "https://github.com/" + repo + "/releases",
        publishedAt: null, notes: null,
        error: tags.status === 404
          ? "仓库私有或没有 Release（公开 API 看不到）。把仓库/镜像设为公开，或把 updateApiBase 换成能透传 GitHub API 的反代（例：https://gh-proxy.com/https://api.github.com）"
          : "拿不到 tags：HTTP " + tags.status
      });
    }

    const msg = rel.json?.message ? String(rel.json.message) : "HTTP " + rel.status;
    return finish({
      ok: false, latest: null, tag: null, url: "https://github.com/" + repo + "/releases",
      publishedAt: null, notes: null,
      error: rel.status === 403
        ? "GitHub 接口限流（" + msg + "）。可换镜像源 updateApiBase（例：https://gh-proxy.com/https://api.github.com），或等一会儿再试"
        : "查询失败：" + msg
    });
  } catch (e: any) {
    return finish({
      ok: false, latest: null, tag: null, url: "https://github.com/" + repo + "/releases",
      publishedAt: null, notes: null,
      error: "连不上更新源（" + (e?.message ?? String(e)) + "）。国内可把 updateApiBase 换成反代前缀，例如 https://gh-proxy.com/https://api.github.com"
    });
  }
}

/** 测试用：清空缓存 */
export function resetUpdateCache(): void {
  cache.clear();
}
