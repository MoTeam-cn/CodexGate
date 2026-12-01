import { t } from "@/i18n/index.ts";

/**
 * 全站文案统一入口：英文枚举在这里翻译，视图里不要再出现英文状态词。
 * 所有函数都走 i18n 的 t()，切换语言后（locale 是 ref）用到它们的地方会自动重算。
 */
export type TagType = "default" | "success" | "warning" | "error" | "info";

/* ---------------- 枚举 ---------------- */

const STATUS_TYPES: Record<string, TagType> = {
  active: "success", exhausted: "warning", error: "error", disabled: "error", cooldown: "warning"
};

export function statusOf(code: string): { text: string; type: TagType } {
  const text = t("status." + code);
  return { text: text.startsWith("status.") ? code : text, type: STATUS_TYPES[code] ?? "default" };
}

/** 套餐枚举 → 词条键（下划线那种要单独映射，别靠驼峰猜） */
const PLAN_KEYS: Record<string, string> = {
  free: "plan.free", plus: "plan.plus", pro: "plan.pro", team: "plan.team",
  business: "plan.business", enterprise: "plan.enterprise", edu: "plan.edu",
  self_serve_business_usage_based: "plan.selfServeBusiness"
};

export function planText(plan: string | null | undefined): string {
  if (!plan) return "—";
  const key = PLAN_KEYS[plan];
  if (!key) return plan;
  const text = t(key);
  return text === key ? plan : text;
}

export function auditOf(code: string): { text: string; type: TagType } {
  const types: Record<string, TagType> = { match: "success", variant: "warning", mismatch: "error", unknown: "default" };
  const text = t("audit." + code);
  return { text: text.startsWith("audit.") ? code : text, type: types[code] ?? "default" };
}

export function outcomeOf(code: string): string {
  const text = t("outcome." + code);
  return text.startsWith("outcome.") ? code : text;
}

export function protocolOf(code: string): string {
  const text = t("protocol." + code);
  return text.startsWith("protocol.") ? code : text;
}

export function levelOf(code: string): { text: string; type: TagType } {
  const types: Record<string, TagType> = { debug: "default", info: "info", warn: "warning", error: "error" };
  const text = t("level." + code);
  return { text: text.startsWith("level.") ? code : text, type: types[code] ?? "default" };
}

export function authModeOf(code: string): string {
  const text = t("auth_mode." + code);
  return text.startsWith("auth_mode.") ? code : text;
}

export function bindingKindOf(code: string): string {
  const text = t("binding." + code);
  return text.startsWith("binding.") ? code : text;
}

/** 配置项枚举的说法（设置页下拉与只读表） */
const OPTION_VALUES: Record<string, string[]> = {
  guardMode: ["strict", "lenient", "off"],
  headerMode: ["canonical", "union", "off"],
  bodyNormalize: ["canonical", "off"],
  fingerprintMode: ["off", "device", "session", "full"],
  reasoningConflict: ["strict", "strip", "off"],
  telemetryInspect: ["block", "strip", "log", "off"],
  contextGuard: ["block", "log", "off"],
  modelAuditMode: ["log", "block", "off"],
  modelValidation: ["strict", "off"],
  ipCheckMode: ["off", "warn", "block"]
};

export function optionLabel(group: string, value: string): string {
  const key = "option." + group + "." + value;
  const text = t(key);
  return text === key ? value : text;
}

export function optionsOf(group: string, values: string[]): Array<{ label: string; value: string }> {
  const list = values && values.length ? values : (OPTION_VALUES[group] ?? []);
  return list.map((v) => ({ label: optionLabel(group, v), value: v }));
}

/** 需要重启的配置项名称 */
export function restartLabelOf(key: string): string {
  const k = "restart." + key;
  const text = t(k);
  return text === k ? key : text;
}

/* ---------------- 数值与时间 ---------------- */

/** token 数 → 带千分位的说法 */
export function tokenText(n: number | null | undefined): string {
  if (!n || n <= 0) return "—";
  return n.toLocaleString("en-US") + " tokens";
}

/** 500000 → "500K"，用于表格里的小标签（完整数值放 tooltip） */
export function compactTokens(n: number | null | undefined): string {
  if (!n || n <= 0) return "—";
  if (n >= 1000000) return (n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1) + "M";
  if (n >= 1000) return Math.round(n / 1000) + "K";
  return String(n);
}

/** 秒 → 「3 小时」/「2.5 天」 */
export function durationText(sec: number | null | undefined): string {
  if (!sec || sec <= 0) return "—";
  if (sec >= 86400) return t("unit.day", { v: trimNum(sec / 86400) });
  if (sec >= 3600) return t("unit.hour", { v: trimNum(sec / 3600) });
  return t("unit.minute", { v: Math.round(sec / 60) });
}

function trimNum(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** 绝对时间（秒）→ 相对说法 */
export function relativeText(atSec: number | null | undefined, nowSec = Math.floor(Date.now() / 1000)): string {
  if (!atSec) return "—";
  const diff = atSec - nowSec;
  if (diff <= 0) return t("time.expired");
  if (diff < 60) return t("time.lessThanMinute");
  return resetText(atSec, nowSec);
}

/** 浏览器本地时区名，例如 Asia/Shanghai */
export function tzName(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
  } catch {
    return "local";
  }
}

/** 秒级时间戳 → 本地 "MM-DD HH:mm" */
export function fmtShort(sec: number | null | undefined): string {
  if (!sec) return "—";
  const d = new Date(sec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}

/** 重置倒计时：6.4 天后 / 3 小时后 / 10 分钟后 / 已到期 */
export function resetText(atSec: number | null | undefined, nowSec = Math.floor(Date.now() / 1000)): string {
  if (!atSec) return "—";
  const diff = atSec - nowSec;
  if (diff <= 0) return t("time.expired");
  if (diff < 3600) return t("time.inMinutes", { v: Math.max(1, Math.round(diff / 60)) });
  if (diff < 86400) return t("time.inHours", { v: trimNum(diff / 3600) });
  return t("time.inDays", { v: trimNum(diff / 86400) });
}

/** 一行说清某个重置点：本地时间 + 时区 + 倒计时 */
export function resetLine(atSec: number | null | undefined): string {
  if (!atSec) return "—";
  return fmtShort(atSec) + " " + t("text.reset") + " (" + tzName() + ") · " + resetText(atSec);
}

/** 额度：无限 / 无额度 / 具体余额，不把 null 直接甩到界面上 */
export function creditsText(usage: any, fallbackBalance?: string | null): { text: string; type: TagType } {
  if (usage?.credits) {
    const c = usage.credits;
    if (c.unlimited === true) return { text: t("credits.unlimited"), type: "success" };
    if (c.balance !== null && c.balance !== undefined && Number(c.balance) > 0) {
      return { text: t("credits.balance", { v: c.balance }), type: "success" };
    }
    if (c.hasCredits === false) return { text: t("credits.none"), type: "default" };
    return { text: t("credits.plan"), type: "info" };
  }
  if (fallbackBalance && fallbackBalance !== "null") return { text: fallbackBalance, type: "default" };
  return { text: t("common.unknown"), type: "default" };
}

/** 令牌状态的标签类型 */
export function tokenStateOf(state: string): { text: string; type: TagType } {
  const types: Record<string, TagType> = { ok: "success", expiring: "warning", expired: "error", static: "default" };
  const text = t("account.token." + state);
  return { text: text.startsWith("account.token.") ? state : text, type: types[state] ?? "default" };
}
