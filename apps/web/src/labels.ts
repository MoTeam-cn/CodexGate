/** 全站中文文案：所有英文枚举都在这里翻译，视图里不要再出现英文状态词 */
export type TagType = "default" | "success" | "warning" | "error" | "info";

export const PLAN: Record<string, string> = {
  free: "免费版", plus: "Plus", pro: "Pro", team: "团队版", business: "商业版",
  enterprise: "企业版", edu: "教育版", self_serve_business_usage_based: "企业版（按量）"
};

export const STATUS: Record<string, { text: string; type: TagType }> = {
  active: { text: "正常", type: "success" },
  exhausted: { text: "额度用尽", type: "warning" },
  error: { text: "异常", type: "error" },
  disabled: { text: "已停用", type: "error" },
  cooldown: { text: "冷却中", type: "warning" }
};

export const AUDIT: Record<string, { text: string; type: TagType }> = {
  match: { text: "一致", type: "success" },
  variant: { text: "同族别名", type: "warning" },
  mismatch: { text: "疑似掺水", type: "error" },
  unknown: { text: "未知", type: "default" }
};

export const OUTCOME: Record<string, string> = {
  ok: "成功", exhausted: "额度用尽", stream_error: "流中断", model_mismatch: "模型不符",
  auth_error: "鉴权失败", upstream_error: "上游错误", client_error: "请求错误",
  rate_limited: "被限流", timeout: "超时", egress_blocked: "出口被拦",
  account_unavailable: "账号不可用", failed_over: "已换号成功", unknown: "未知"
};

export const PROTOCOL: Record<string, string> = {
  responses: "响应接口", chat: "对话接口", images: "生图接口", models: "模型目录", usage: "用量"
};

export const LEVEL: Record<string, { text: string; type: TagType }> = {
  debug: { text: "调试", type: "default" },
  info: { text: "信息", type: "info" },
  warn: { text: "警告", type: "warning" },
  error: { text: "错误", type: "error" }
};

export const AUTH_MODE: Record<string, string> = { oauth: "订阅账号", api_key: "API Key" };

export const BINDING_KIND: Record<string, string> = {
  session: "会话", thread: "线程", prompt_cache_key: "缓存键", header: "请求头"
};

/** 配置项枚举的中文说法（设置页的下拉与只读表都用它） */
export const OPTION: Record<string, Record<string, string>> = {
  guardMode: { strict: "严格", lenient: "宽松", off: "关闭" },
  headerMode: { canonical: "规范（白名单）", union: "兼容（白名单 + x-*）", off: "关闭" },
  bodyNormalize: { canonical: "规范", off: "关闭" },
  fingerprintMode: { off: "关闭", device: "设备级", session: "会话级", full: "全量" },
  reasoningConflict: { strict: "严格（不换号）", strip: "剔除历史", off: "关闭" },
  telemetryInspect: { block: "拦截", strip: "剔除", log: "仅记录", off: "关闭" },
  contextGuard: { block: "拦截", log: "仅记录", off: "关闭" },
  modelAuditMode: { log: "仅记录", block: "拦截", off: "关闭" },
  modelValidation: { strict: "严格", off: "关闭" },
  ipCheckMode: { off: "关闭", warn: "告警", block: "阻断" }
};

export function optionLabel(group: string, value: string): string {
  return OPTION[group]?.[value] ?? value;
}

export function optionsOf(group: string, values: string[]): Array<{ label: string; value: string }> {
  return values.map((v) => ({ label: optionLabel(group, v), value: v }));
}

/** 需要重启的配置项中文名 */
export const RESTART_LABEL: Record<string, string> = {
  port: "监听端口", host: "监听地址", publicUrl: "对外地址", dataDir: "数据目录", adminToken: "面板密钥",
  oauthCallbackPort: "登录回调端口", logLevel: "日志级别", secret: "内部密钥",
  transportAlpn: "传输协议（ALPN）", tlsMin: "最低 TLS 版本", tlsMax: "最高 TLS 版本",
  tlsCiphers: "加密套件表", tlsEcdhCurve: "密钥交换曲线", tlsSigalgs: "签名算法表",
  proxyTls: "代理是否终结 TLS", maxSockets: "最大并发连接", sseIdleTimeoutMs: "流式空闲超时",
  imageTimeoutMs: "生图超时", maxBodyBytes: "请求体上限",
  fingerprintOriginator: "发起来源（originator）", fingerprintUaVersion: "客户端版本号",
  fingerprintOs: "系统标识", fingerprintArch: "架构标识", fingerprintTerm: "终端标识",
  guardRequire: "必须携带的头", engineSignals: "引擎指纹信号", ipCheckUrl: "自检地址",
  tokenAutoRefresh: "自动续期", tokenRefreshIntervalSec: "续期巡检间隔",
  tokenRefreshLeadSec: "提前续期窗口", usagePollSec: "额度轮询间隔"
};

/** token 数 → 带千分位的中文说明 */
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

/** 秒 → 中文时长 */
export function durationText(sec: number | null | undefined): string {
  if (!sec || sec <= 0) return "—";
  if (sec >= 86400) {
    const d = sec / 86400;
    return (Number.isInteger(d) ? d : d.toFixed(1)) + " 天";
  }
  if (sec >= 3600) {
    const h = sec / 3600;
    return (Number.isInteger(h) ? h : h.toFixed(1)) + " 小时";
  }
  return Math.round(sec / 60) + " 分钟";
}

/** 绝对时间（秒）→ 「3 小时后重置」这样的相对说法 */
export function relativeText(atSec: number | null | undefined, nowSec = Math.floor(Date.now() / 1000)): string {
  if (!atSec) return "—";
  const diff = atSec - nowSec;
  if (diff <= 0) return "已到期";
  if (diff < 60) return "不到 1 分钟";
  if (diff < 3600) return Math.round(diff / 60) + " 分钟后";
  if (diff < 86400) return (diff / 3600).toFixed(1).replace(/\.0$/, "") + " 小时后";
  return (diff / 86400).toFixed(1).replace(/\.0$/, "") + " 天后";
}

/** 浏览器本地时区名，例如 Asia/Shanghai —— 所有时间都用它渲染，避免"UTC 还是本地"的歧义 */
export function tzName(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "本地时区";
  } catch {
    return "本地时区";
  }
}

/** 秒级时间戳 → 本地 "MM-DD HH:mm"（列表里够用，不上年份） */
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
  if (diff <= 0) return "已到期";
  if (diff < 3600) return Math.max(1, Math.round(diff / 60)) + " 分钟后";
  if (diff < 86400) return (diff / 3600).toFixed(1).replace(/\.0$/, "") + " 小时后";
  return (diff / 86400).toFixed(1).replace(/\.0$/, "") + " 天后";
}

/** 一行说清某个重置点：本地时间 + 时区 + 倒计时 */
export function resetLine(atSec: number | null | undefined): string {
  if (!atSec) return "—";
  return fmtShort(atSec) + " 重置（" + tzName() + "）· 还有 " + resetText(atSec);
}

/** 额度：无限 / 无额度 / 具体余额，不把 null 直接甩到界面上 */
export function creditsText(usage: any, fallbackBalance?: string | null): { text: string; type: TagType } {
  if (usage?.credits) {
    const c = usage.credits;
    if (c.unlimited === true) return { text: "无限额度", type: "success" };
    if (c.balance !== null && c.balance !== undefined && Number(c.balance) > 0) {
      return { text: "余额 " + c.balance, type: "success" };
    }
    if (c.hasCredits === false) return { text: "无额度", type: "default" };
    return { text: "按套餐计费", type: "info" };
  }
  if (fallbackBalance && fallbackBalance !== "null") return { text: fallbackBalance, type: "default" };
  return { text: "未知", type: "default" };
}

export function planText(plan: string | null | undefined): string {
  if (!plan) return "—";
  return PLAN[plan] ?? plan;
}
