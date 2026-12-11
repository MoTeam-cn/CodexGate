import { computed } from "vue";
import { createI18n } from "vue-i18n";
import { en } from "@/i18n/en.ts";
import { SRC_EN } from "@/i18n/src-en.ts";
import { zh } from "@/i18n/zh.ts";

/**
 * 多语言：vue-i18n 驱动（composition 模式，不用 legacy API）。
 *
 *   const { t, locale, setLocale } = useI18n();
 *   t("account.col.token")            → 当前语言
 *   t("common.deleted", { n: 3 })     → 支持 {n} 占位
 *
 * 中文是基准语言：英文缺词时 vue-i18n 自动 fallback 到 zh；
 * 两边都缺则原样返回键名（开发期一眼能看出漏了）。
 * 非组件环境（labels.ts / ui.ts / composables）直接用导出的 t()，走的是 global scope。
 */
export type Locale = "zh" | "en";

export const LOCALES: Array<{ value: Locale; label: string }> = [
  { value: "zh", label: "中文" },
  { value: "en", label: "English" }
];

const STORAGE_KEY = "cgw_locale";

function detect(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "zh" || saved === "en") return saved;
    return String(navigator.language ?? "").toLowerCase().startsWith("zh") ? "zh" : "en";
  } catch {
    return "zh";
  }
}

export const i18n = createI18n({
  legacy: false,
  globalInjection: true,
  locale: detect(),
  fallbackLocale: "zh",
  messages: { zh, en },
  /* 缺词就回落到中文，别在控制台刷警告（测试里会强制两边键一致） */
  missingWarn: false,
  fallbackWarn: false
});

/** 当前语言（i18n.global.locale 本身就是 ref，直接透出去给模板/计算属性用） */
export const locale = i18n.global.locale as unknown as { value: Locale };

export function setLocale(next: Locale): void {
  locale.value = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* 隐私模式就算了 */
  }
  syncHtmlLang();
}

function syncHtmlLang(): void {
  try {
    document.documentElement.lang = locale.value === "zh" ? "zh-CN" : "en";
  } catch {
    /* 非浏览器环境 */
  }
}

/**
 * 非组件用的翻译函数。
 * 注意它读的是 i18n.global.locale，所以在 computed / 渲染函数里调用依然能跟着语言变。
 */
export function t(key: string, params?: Record<string, string | number>): string {
  return params ? i18n.global.t(key, params) : i18n.global.t(key);
}

/**
 * 按中文原文翻译（给没抽 key 的历史文案用）。
 * 读 locale.value，所以在模板/计算属性里调用会跟着语言切换。
 */
export function tSrc(zh: string): string {
  if (locale.value === "zh") return zh;
  return SRC_EN[zh] ?? zh;
}

export function hasKey(key: string): boolean {
  return key in zh;
}

const DICTS: Record<Locale, Record<string, string>> = { zh, en };

/** 某语言覆盖率（设置页「关于」里可以显示，也方便知道还差多少） */
export function coverage(l: Locale): { done: number; total: number; pct: number } {
  const all = Object.keys(zh);
  const dict = DICTS[l];
  const done = all.filter((k) => dict[k] !== undefined).length;
  return { done, total: all.length, pct: Math.round((done / Math.max(1, all.length)) * 100) };
}

export function useI18n() {
  return {
    t,
    tSrc,
    locale,
    setLocale,
    locales: LOCALES,
    isZh: computed(() => locale.value === "zh")
  };
}

syncHtmlLang();
