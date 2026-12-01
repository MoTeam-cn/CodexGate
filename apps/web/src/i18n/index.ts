import { computed, ref } from "vue";
import { en } from "./en.ts";
import { zh } from "./zh.ts";

/**
 * i18n：手写的极简实现（不引 vue-i18n，面板就两个语言，没必要多 40KB）。
 *
 * 用法：
 *   const { t, locale, setLocale } = useI18n();
 *   t("account.col.token")            → 按当前语言取文案
 *   t("common.deleted", { n: 3 })     → 支持 {n} 占位
 *
 * 缺词策略：当前语言没有的键回落到中文，中文也没有就原样输出键名（开发时一眼能看见漏了）。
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
    /* 没存过就看浏览器：中文环境用中文，其它英文 */
    return String(navigator.language ?? "").toLowerCase().startsWith("zh") ? "zh" : "en";
  } catch {
    return "zh";
  }
}

export const locale = ref<Locale>(detect());

const DICTS: Record<Locale, Record<string, string>> = { zh, en };

export function setLocale(next: Locale): void {
  locale.value = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* 隐私模式就算了 */
  }
  try {
    document.documentElement.lang = next === "zh" ? "zh-CN" : "en";
  } catch {
    /* 非浏览器环境 */
  }
}

/** 取文案；带 {name} 占位替换 */
export function t(key: string, params?: Record<string, string | number>): string {
  const dict = DICTS[locale.value] ?? zh;
  let text = dict[key] ?? zh[key];
  if (text === undefined) return key;
  if (params) {
    for (const [k, v] of Object.entries(params)) text = text.split("{" + k + "}").join(String(v));
  }
  return text;
}

export function hasKey(key: string): boolean {
  return key in zh;
}

/** 某个语言的覆盖率（面板「关于」里显示，也方便自己知道还差多少） */
export function coverage(l: Locale): { done: number; total: number; pct: number } {
  const all = Object.keys(zh);
  const dict = DICTS[l];
  const done = all.filter((k) => dict[k] !== undefined).length;
  return { done, total: all.length, pct: Math.round((done / Math.max(1, all.length)) * 100) };
}

export function useI18n() {
  return {
    t,
    locale,
    setLocale,
    locales: LOCALES,
    isZh: computed(() => locale.value === "zh")
  };
}

/* 首次运行把 <html lang> 对齐，避免屏幕阅读器和浏览器翻译插件认错语言 */
try {
  document.documentElement.lang = locale.value === "zh" ? "zh-CN" : "en";
} catch {
  /* ignore */
}
