import { computed, ref } from "vue";

/**
 * 更新检查（纯前端）。
 *
 * 后端只负责告诉我们"当前版本是多少"，最新版本由浏览器直接问 GitHub：
 *   GET https://api.github.com/repos/{repo}/releases/latest
 * 这样做的好处是网关不需要出站访问 GitHub（它本来可能连不上），也不用给 API 加配额压力。
 *
 * 结果放「缓存桶」（localStorage，单键），**6 小时过期**：
 *   查过一次之后 6 小时内不再请求 GitHub（未登录时 GitHub 限额 60 次/小时，别浪费）；
 *   用户点「重新检查」可以强制刷新。
 */
/**
 * 仓库地址可以在构建时用 VITE_UPDATE_REPO 覆盖，例如指向你自己的公开镜像：
 *   VITE_UPDATE_REPO=someone/codexgate npm --prefix web run build
 */
export const REPO = String((import.meta as any).env?.VITE_UPDATE_REPO ?? "MoTeam-cn/CodexGate");

const CACHE_KEY = "cgw_update_check_v1";
const TTL_MS = 6 * 60 * 60 * 1000;

export interface UpdateInfo {
  /** 上次检查时间（毫秒） */
  checkedAt: number;
  /** 后端当前版本 */
  current: string;
  /** GitHub 最新版本（可能为 null：没 release / 请求失败） */
  latest: string | null;
  tag: string | null;
  url: string | null;
  publishedAt: string | null;
  notes: string | null;
  /** 出错信息（限流、网络不通等），有 error 时不算"有新版本" */
  error: string | null;
}

/** 0.4.0 / v0.4.0 / 0.4.0-beta.1 → [0,4,0]，忽略预发布后缀用于比较 */
export function parseVersion(v: string | null | undefined): number[] {
  if (!v) return [0, 0, 0];
  return String(v)
    .trim()
    .replace(/^v/i, "")
    .split("-")[0]
    .split(".")
    .map((n) => {
      const x = parseInt(n, 10);
      return Number.isFinite(x) ? x : 0;
    });
}

/** a 是否比 b 新 */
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
    if (!parsed || typeof parsed.checkedAt !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeCache(info: UpdateInfo): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(info));
  } catch {
    /* 隐私模式下写不进去就算了，下次再查 */
  }
}

const info = ref<UpdateInfo | null>(readCache());
const checking = ref(false);

/** 缓存是否还在 6 小时有效期内 */
export function cacheFresh(now = Date.now()): boolean {
  const v = info.value;
  return !!v && now - v.checkedAt < TTL_MS;
}

async function fetchLatest(): Promise<Partial<UpdateInfo>> {
  const headers = { accept: "application/vnd.github+json" };
  const res = await fetch("https://api.github.com/repos/" + REPO + "/releases/latest", { headers });

  if (res.status === 404) {
    /* 私有仓库或还没发 Release：公开 API 一律 404，这个情况要说人话 */
    const tags = await fetch("https://api.github.com/repos/" + REPO + "/tags?per_page=1", { headers });
    if (tags.status === 404) {
      throw new Error("拿不到发布信息：仓库是私有的（公开 API 看不到）或还没发布 Release。可把 VITE_UPDATE_REPO 指向公开镜像。");
    }
    if (!tags.ok) throw new Error(tags.status === 403 ? "GitHub 接口限流了，稍后再试" : "GitHub 返回 " + tags.status);
    const list = (await tags.json()) as Array<{ name: string }>;
    const tag = list[0]?.name ?? null;
    return {
      latest: tag,
      tag,
      url: "https://github.com/" + REPO + "/releases",
      publishedAt: null,
      notes: null
    };
  }
  if (!res.ok) throw new Error(res.status === 403 ? "GitHub 接口限流了，稍后再试" : "GitHub 返回 " + res.status);
  const rel = (await res.json()) as any;
  return {
    latest: String(rel.tag_name ?? rel.name ?? "").replace(/^v/i, "") || null,
    tag: rel.tag_name ?? null,
    url: rel.html_url ?? null,
    publishedAt: rel.published_at ?? null,
    notes: typeof rel.body === "string" ? rel.body.slice(0, 1200) : null
  };
}

/**
 * 检查更新。force=false 时若缓存未满 6 小时直接返回缓存，不发请求。
 * current 由调用方传入（来自后端 sys.status / overview）。
 */
export async function checkForUpdate(current: string, force = false): Promise<UpdateInfo | null> {
  if (!force && cacheFresh()) {
    info.value = { ...info.value!, current: current || info.value!.current };
    return info.value;
  }
  checking.value = true;
  try {
    const latest = await fetchLatest();
    info.value = {
      checkedAt: Date.now(),
      current,
      latest: latest.latest ?? null,
      tag: latest.tag ?? null,
      url: latest.url ?? null,
      publishedAt: latest.publishedAt ?? null,
      notes: latest.notes ?? null,
      error: null
    };
  } catch (e: any) {
    info.value = {
      checkedAt: Date.now(),
      current,
      latest: info.value?.latest ?? null,
      tag: info.value?.tag ?? null,
      url: info.value?.url ?? null,
      publishedAt: info.value?.publishedAt ?? null,
      notes: null,
      error: e?.message ?? String(e)
    };
  } finally {
    writeCache(info.value!);
    checking.value = false;
  }
  return info.value;
}

export function useUpdateCheck() {
  return {
    info,
    checking,
    /** 有新版本可用（且没有报错） */
    hasUpdate: computed(() => {
      const v = info.value;
      return !!v && !v.error && isNewer(v.latest, v.current);
    }),
    lastCheckedText: computed(() => {
      const v = info.value;
      if (!v) return "还没检查过";
      const mins = Math.floor((Date.now() - v.checkedAt) / 60000);
      if (mins < 1) return "刚刚";
      if (mins < 60) return mins + " 分钟前";
      return Math.floor(mins / 60) + " 小时前";
    }),
    checkForUpdate
  };
}
