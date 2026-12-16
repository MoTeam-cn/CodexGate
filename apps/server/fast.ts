/**
 * Codex Fast 模式（service_tier=priority）的网关支持。
 *
 * 上游模型目录里没有独立的 "fast" 模型：Fast 是每个模型 service_tiers 里的一个档位
 * （id=priority，name=Fast，description="2x speed, increased usage" 之类）。
 * Codex 客户端选 Fast 时直接发 service_tier:"priority"（config 里写 "fast" 也会归一成它）。
 * 有些客户端只会按模型 ID 选模型，所以网关额外提供 `<slug>-fast` 虚拟模型：
 * 解析回真实 slug，并强制 service_tier=priority。见 docs/fast-mode.md。
 */

export const FAST_ALIAS_SUFFIX = "-fast";
export const FAST_SERVICE_TIER = "priority";

/** 该模型是否支持 Fast（与 codex 的 ModelPreset::supports_fast_mode 同口径） */
export function supportsFastTier(raw: any): boolean {
  const tiers = Array.isArray(raw?.service_tiers) ? raw.service_tiers : [];
  if (tiers.some((t: any) => {
    const id = String(t?.id ?? "").toLowerCase();
    return id === "priority" || id === "fast";
  })) return true;
  const speed = Array.isArray(raw?.additional_speed_tiers) ? raw.additional_speed_tiers : [];
  return speed.some((x: any) => String(x ?? "").toLowerCase() === "fast");
}

/** `foo-fast` → `foo`；不是这个形状返回 null */
export function fastAliasOf(model: string): string | null {
  if (typeof model !== "string" || !model.endsWith(FAST_ALIAS_SUFFIX)) return null;
  const base = model.slice(0, -FAST_ALIAS_SUFFIX.length);
  return base || null;
}

/**
 * 在真实模型条目里解析 `-fast` 别名：
 * - 模型目录里本来就有同名真实模型（例如上游真出了 `xxx-fast`）→ 不劫持，按真实模型走
 * - 基础模型不存在，或基础模型不支持 Fast → null（当普通未知模型处理）
 */
export function resolveFastAlias<T extends { slug: string; raw: any }>(
  model: string,
  entries: T[]
): { base: T; alias: string } | null {
  const baseName = fastAliasOf(model);
  if (!baseName) return null;
  if (entries.some((e) => e.slug === model)) return null;
  const base = entries.find((e) => e.slug === baseName)
    ?? entries.find((e) => e.slug.toLowerCase() === baseName.toLowerCase());
  if (!base || !supportsFastTier(base.raw)) return null;
  return { base, alias: model };
}

/** 由真实模型条目派生 `<slug>-fast` 展示条目：去掉档位列表，避免再挂一层 Fast 开关 */
export function fastAliasEntry<T extends { slug: string; displayName: string; raw: any }>(m: T): T {
  const raw = structuredClone(m.raw ?? {});
  const slug = m.slug + FAST_ALIAS_SUFFIX;
  const displayName = (m.displayName || m.slug) + " (Fast)";
  raw.slug = slug;
  raw.display_name = displayName;
  if (typeof raw.description === "string") raw.description = raw.description + " · Fast (service_tier=priority)";
  raw.service_tiers = [];
  raw.additional_speed_tiers = [];
  raw.default_service_tier = null;
  return { ...m, slug, displayName, raw };
}

/** 把 service_tier=priority 放进 codex 规范位置（紧跟 stream 之后），返回新对象（不原地改） */
export function withPriorityTier(body: any): any {
  const out: any = {};
  let placed = false;
  for (const [k, v] of Object.entries(body ?? {})) {
    if (k === "service_tier") continue;
    out[k] = v;
    if (k === "stream" && !placed) { out.service_tier = FAST_SERVICE_TIER; placed = true; }
  }
  if (!placed) out.service_tier = FAST_SERVICE_TIER;
  return out;
}

/** `fast` / `priority` → priority；`flex` → flex；其余（auto/default/空）→ null（不发给上游） */
export function canonicalServiceTier(tier: unknown): string | null {
  if (typeof tier !== "string") return null;
  const t = tier.trim().toLowerCase();
  if (t === "fast" || t === "priority") return FAST_SERVICE_TIER;
  if (t === "flex") return "flex";
  return null;
}

export interface PublicModelList {
  object: "list";
  data: any[];
  models: any[];
}

/**
 * /v1/models 输出：codex 形状 models[] 与 OpenAI 形状 data[] 同时给。
 * 支持 Fast 的真实模型后面紧跟一个 `<slug>-fast` 虚拟模型（同一上下文窗口）。
 */
export function buildPublicModelList(
  union: Array<{
    slug: string; displayName: string; contextWindow: number;
    maxContextWindow: number; autoCompactTokenLimit: number; raw: any;
  }>,
  disabled: string[],
  now: number
): PublicModelList {
  const real = new Set(union.map((m) => m.slug));
  const models: any[] = [];
  const data: any[] = [];
  const shape = (m: any, raw: any) => ({
    id: m.slug,
    object: "model",
    created: now,
    owned_by: "openai",
    context_window: m.contextWindow || null,
    max_context_window: m.maxContextWindow || null,
    auto_compact_token_limit: m.autoCompactTokenLimit || null,
    display_name: m.displayName || null,
    supports_reasoning: Array.isArray(raw?.supported_reasoning_levels) ? raw.supported_reasoning_levels.length > 0 : null
  });
  for (const m of union) {
    models.push(m.raw);
    data.push(shape(m, m.raw));
    const aliasSlug = m.slug + FAST_ALIAS_SUFFIX;
    if (!supportsFastTier(m.raw) || real.has(aliasSlug) || disabled.includes(aliasSlug)) continue;
    const alias = fastAliasEntry(m);
    models.push(alias.raw);
    data.push(shape(alias, alias.raw));
  }
  return { object: "list", data, models };
}
