import type { DialogApi, MessageApi, NotificationApi } from "naive-ui";

/**
 * 全局消息桥：naive-ui 的 message/dialog/notification 必须在 provider 内部用 useXxx() 取，
 * 而 view 里的异步回调（轮询、定时器）不在 setup 上下文里，所以统一接到这里，
 * 任何模块都能直接 toast.success(...) / ask(...) / notify.ok(...)。
 */
let messageApi: MessageApi | null = null;
let dialogApi: DialogApi | null = null;
let notificationApi: NotificationApi | null = null;

export function bindUi(m: MessageApi, d: DialogApi, n: NotificationApi): void {
  messageApi = m;
  dialogApi = d;
  notificationApi = n;
}

export const toast = {
  success: (text: string) => messageApi?.success(text, { duration: 2500 }),
  error: (text: string) => messageApi?.error(String(text).slice(0, 200), { duration: 5000 }),
  warn: (text: string) => messageApi?.warning(String(text).slice(0, 200), { duration: 4000 }),
  info: (text: string) => messageApi?.info(String(text).slice(0, 200), { duration: 3000 })
};

export const notify = {
  ok: (title: string, body: string) => notificationApi?.success({ title, content: body, duration: 6000, keepAliveOnHover: true }),
  bad: (title: string, body: string) => notificationApi?.error({ title, content: String(body).slice(0, 300), duration: 8000, keepAliveOnHover: true }),
  info: (title: string, body: string) => notificationApi?.info({ title, content: body, duration: 6000 })
};

/** 破坏性操作确认：返回 true 才继续 */
export function ask(opts: { title: string; body: string; ok?: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    if (!dialogApi) { resolve(globalThis.confirm(opts.title + "\n" + opts.body)); return; }
    dialogApi.warning({
      title: opts.title,
      content: opts.body,
      positiveText: opts.ok ?? "确定",
      negativeText: "取消",
      onPositiveClick: () => resolve(true),
      onNegativeClick: () => resolve(false),
      onClose: () => resolve(false),
      onMaskClick: () => resolve(false)
    });
  });
}

/** 复制到剪贴板（https/localhost 之外 navigator.clipboard 不可用时回落 textarea） */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success("已复制");
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      if (ok) { toast.success("已复制"); return true; }
    } catch { /* ignore */ }
    toast.warn("复制失败，请手动选中");
    return false;
  }
}

export function errText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes("401")) return "面板密钥无效或已过期";
  if (msg.includes("Failed to fetch") || msg.includes("NetworkError")) return "连不上网关（进程还活着吗？）";
  return msg;
}
