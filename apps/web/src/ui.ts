import { h } from "vue";
import { NInput, type DialogApi, type MessageApi, type NotificationApi } from "naive-ui";
import { t, tSrc } from "@/i18n/index.ts";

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
      positiveText: opts.ok ?? tSrc("确定"),
      negativeText: tSrc("取消"),
      onPositiveClick: () => resolve(true),
      onNegativeClick: () => resolve(false),
      onClose: () => resolve(false),
      onMaskClick: () => resolve(false)
    });
  });
}

/**
 * 复制到剪贴板。
 *
 * 为什么不能只靠 navigator.clipboard：它只在**安全上下文**（https / localhost）存在。
 * 内网 `http://192.168.x.x` 打开面板时它是 undefined / 拒绝写，所以：
 *   1. 安全上下文 → 异步 Clipboard API（最省事）
 *   2. 否则 → **同步** execCommand（必须留在用户点击的同一个调用栈里，中间不能 await，
 *      否则用户手势过期，execCommand 直接返回 false）
 *   3. 都失败 → 弹出已全选的文本框，让用户自己 Ctrl+C
 */
export function copyText(text: string): boolean {
  const value = String(text ?? "");

  /* 1) 安全上下文：优先用现代 API（但它是异步的，失败也不影响下面的同步兜底） */
  if (typeof window !== "undefined" && window.isSecureContext && navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(value).then(
      () => toast.success(t("common.copied")),
      () => { if (!execCopy(value)) showManualCopy(value); }
    );
    return true;
  }

  /* 2) 非安全上下文：同步 execCommand，必须在点击的同一栈里执行 */
  if (execCopy(value)) {
    toast.success(t("common.copied"));
    return true;
  }

  /* 3) 兜底：给个全选好的输入框 */
  showManualCopy(value);
  return false;
}

/** 老派但管用：临时 textarea + execCommand("copy") */
function execCopy(value: string): boolean {
  try {
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    /* 必须在视口里且可选中，否则某些浏览器会拒绝复制；用 1px + 透明骗过去 */
    ta.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;outline:none;box-shadow:none;background:transparent;opacity:0;";
    document.body.appendChild(ta);

    const sel = document.getSelection();
    const prev = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;

    ta.focus();
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    document.body.removeChild(ta);
    if (prev && sel) { sel.removeAllRanges(); sel.addRange(prev); }
    return ok;
  } catch {
    return false;
  }
}

/** 最后手段：把内容摆出来让用户自己复制（浏览器彻底禁掉剪贴板时只能这样） */
function showManualCopy(value: string): void {
  toast.warn(t("common.copyManual"));
  dialogApi?.info({
    title: t("common.copy"),
    content: () => h(NInput, {
      value,
      type: "textarea",
      readonly: true,
      autosize: { minRows: 2, maxRows: 8 },
      autofocus: true,
      onVnodeMounted: (vnode: any) => {
        /* 自动聚焦并全选，用户按 Ctrl+C 就行（暴露的方法名各版本不同，防御式调用） */
        const ex = vnode.component?.exposed ?? {};
        try {
          ex.focus?.();
          ex.select?.();
        } catch {
          /* ignore */
        }
      }
    }),
    positiveText: t("common.close")
  });
}

export function errText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes("401")) return tSrc("面板密钥无效或已过期");
  if (msg.includes("Failed to fetch") || msg.includes("NetworkError")) return tSrc("连不上网关（进程还活着吗？）");
  return msg;
}
