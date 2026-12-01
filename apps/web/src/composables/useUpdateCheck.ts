import { tSrc } from "../i18n/index.ts";
import { computed, ref } from "vue";
import { call } from "@/api";

/**
 * 更新检查。
 *
 * 数据源两级（都是前端发起，后端只当有代理的转发器）：
 *   1. 服务端 `update.check`：走网关自己的出口（可配代理与镜像源），国内也能查 —— 首选
 *   2. 浏览器直连 api.github.com：服务端也没网时兜底
 *
 * 结果放「缓存桶」localStorage，**6 小时过期**：查过一次 6 小时内不再请求；
 * 「重新检查」可以强制刷新（服务端缓存同时绕过）。
 */
export const REPO = String((import.meta as any).env?.VITE_UPDATE_REPO ?? "MoTeam-cn/CodexGate");

const CACHE_KEY = "cgw_update_check_v1";
const ACK_KEY = "cgw_update_ack_v1";
const TTL_MS = 6 * 60 * 60 * 1000;

export interface UpdateInfo {
  checkedAt: number;
  current: string;
  latest: string | null;
  tag: string | null;
  url: string | null;
  publishedAt: string | null;
  notes: string | null;
  error: string | null;
  /** 这次结果是谁查到的：服务端出口 / 浏览器直连 */
  via: "server" | "browser";
}

/**
 * 0.4.0 / v0.4.0 / 0.4.0-beta.1 / codexgate-v0.5.1 / rust-v0.172.0 → [0,4,0]…
 * 从字符串里抠第一段 semver，抠不出来当 0.0.0。
 */
export function parseVersion(v: string | null | undefined): number[] {
  if (!v) return [0, 0, 0];
  const s = String(v).trim();
  const m = s.match(/(\d+\.\d+(?:\.\d+)?)/);
  if (!m) return [0, 0, 0];
  return m[1].split(".").map((n) => {
    const x = parseInt(n, 10);
    return Number.isFinite(x) ? x : 0;
  });
}

export function isNewer(a: string | null | undefined, b: string | null | undefined): boolean {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

function readCache(): UpdateInfo | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UpdateInfo;
    return parsed && typeof parsed.checkedAt === "number" ? parsed : null;
  } catch {
    return null;
  }
}

function writeCache(info: UpdateInfo): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(info));
  } catch {
    /* 隐私模式写不进去就算了 */
  }
}

const info = ref<UpdateInfo | null>(readCache());
const checking = ref(false);

export function cacheFresh(now = Date.now()): boolean {
  const v = info.value;
  return !!v && now - v.checkedAt < TTL_MS;
}

/** 首选的：服务端出口（可走代理 / 镜像源） */
async function fromServer(force: boolean): Promise<Partial<UpdateInfo>> {
  const r = await call<any>("update.check", { force });
  if (!r || typeof r !== "object") throw new Error(tSrc("服务端没有返回结果"));
  return {
    latest: r.latest ?? null,
    tag: r.tag ?? null,
    url: r.url ?? null,
    publishedAt: r.publishedAt ?? null,
    notes: r.notes ?? null,
    error: r.ok ? null : (r.error ?? tSrc("服务端查询失败")),
    via: "server"
  };
}

/** 兜底：浏览器直连 GitHub */
async function fromBrowser(): Promise<Partial<UpdateInfo>> {
  const headers = { accept: "application/vnd.github+json" };
  const res = await fetch("https://api.github.com/repos/" + REPO + "/releases/latest", { headers });

  if (res.status === 404) {
    const tags = await fetch("https://api.github.com/repos/" + REPO + "/tags?per_page=1", { headers });
    if (tags.status === 404) {
      throw new Error(tSrc("拿不到发布信息：仓库是私有的（公开 API 看不到）或还没发布 Release。国内可配 updateApiBase 反代（例：https://gh-proxy.com/https://api.github.com）。"));
    }
    if (!tags.ok) throw new Error(tags.status === 403 ? tSrc("GitHub 接口限流了，稍后再试") : tSrc("GitHub 返回 ") + tags.status);
    const list = (await tags.json()) as Array<{ name: string }>;
    const tag = list[0]?.name ?? null;
    return { latest: tag, tag, url: "https://github.com/" + REPO + "/releases", publishedAt: null, notes: null, via: "browser" };
  }
  if (!res.ok) throw new Error(res.status === 403 ? tSrc("GitHub 接口限流了，稍后再试") : tSrc("GitHub 返回 ") + res.status);
  const rel = (await res.json()) as any;
  return {
    latest: String(rel.tag_name ?? rel.name ?? "").replace(/^v/i, "") || null,
    tag: rel.tag_name ?? null,
    url: rel.html_url ?? null,
    publishedAt: rel.published_at ?? null,
    notes: typeof rel.body === "string" ? rel.body.slice(0, 1200) : null,
    via: "browser"
  };
}

/**
 * 检查更新。force=false 时若缓存未满 6 小时直接返回缓存，不发请求。
 * current 由调用方传入（后端 sys.status / settings 里给的版本）。
 */
export async function checkForUpdate(current: string, force = false): Promise<UpdateInfo | null> {
  if (!force && cacheFresh()) {
    info.value = { ...info.value!, current: current || info.value!.current };
    return info.value;
  }
  checking.value = true;
  let patch: Partial<UpdateInfo> | null = null;
  let error: string | null = null;

  try {
    patch = await fromServer(force);
  } catch (e: any) {
    /* 服务端不可用（没登录 / 后端也没网）→ 浏览器直连兜底 */
    try {
      patch = await fromBrowser();
    } catch (e2: any) {
      error = [e?.message, e2?.message].filter(Boolean).join(" · ") || tSrc("检查失败");
    }
  }

  info.value = {
    checkedAt: Date.now(),
    current,
    latest: patch?.latest ?? null,
    tag: patch?.tag ?? null,
    url: patch?.url ?? null,
    publishedAt: patch?.publishedAt ?? null,
    notes: patch?.notes ?? null,
    error: patch?.error ?? error,
    via: patch?.via ?? "server"
  };
  writeCache(info.value);
  checking.value = false;
  return info.value;
}

/** 提醒过哪个版本（同一个版本只弹一次，别每次进面板都糊脸） */
export function ackVersion(v: string | null | undefined): void {
  if (!v) return;
  try {
    localStorage.setItem(ACK_KEY, String(v));
  } catch {
    /* ignore */
  }
}

export function isAcked(v: string | null | undefined): boolean {
  if (!v) return true;
  try {
    return localStorage.getItem(ACK_KEY) === String(v);
  } catch {
    return false;
  }
}

export function useUpdateCheck() {
  return {
    info,
    checking,
    hasUpdate: computed(() => {
      const v = info.value;
      return !!v && !v.error && isNewer(v.latest, v.current);
    }),
    lastCheckedText: computed(() => {
      const v = info.value;
      if (!v) return tSrc("还没检查过");
      const mins = Math.floor((Date.now() - v.checkedAt) / 60000);
      if (mins < 1) return tSrc("刚刚");
      if (mins < 60) return mins + tSrc(" 分钟前");
      return Math.floor(mins / 60) + tSrc(" 小时前");
    }),
    checkForUpdate
  };
}
