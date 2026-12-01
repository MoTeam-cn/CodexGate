import { tSrc } from "../i18n/index.ts";
import { computed, onUnmounted, ref } from "vue";
import { call, oauth, type OAuthResult } from "@/api.ts";
import { copyText, errText, notify, toast } from "@/ui.ts";

/**
 * OAuth 登录：服务器部署走手动粘贴，本机运行走自动回调。
 * 两种模式都保留，由用户显式选择，不锁死一条路径。
 */
export function useOAuthLogin(onSuccess: () => Promise<void> | void) {
  const mode = ref<"manual" | "auto">("manual");
  const authUrl = ref("");
  const redirectUri = ref("");
  const pending = ref(0);
  const polling = ref(false);
  const startedAt = ref(0);
  const result = ref<OAuthResult | null>(null);
  const manualInput = ref("");
  const starting = ref(false);
  const submitting = ref(false);
  const checking = ref(false);
  let timer: number | null = null;

  const stepCurrent = computed(() => {
    if (result.value?.ok) return 3;
    if (authUrl.value && result.value && !result.value.ok) return 2;
    if (authUrl.value) return 1;
    return 0;
  });

  const regionBlocked = computed(() => {
    const msg = result.value && result.value.ok === false ? result.value.message : "";
    return /地区|Country|region/i.test(msg);
  });

  function stopPolling(): void {
    if (timer !== null) { window.clearInterval(timer); timer = null; }
    polling.value = false;
  }

  function startPolling(): void {
    stopPolling();
    polling.value = true;
    let n = 0;
    timer = window.setInterval(async () => {
      n++;
      try {
        const s = await oauth.status();
        pending.value = s.pending ?? 0;
        if (s.status && s.status.at * 1000 >= startedAt.value - 2000) {
          result.value = s.status;
          stopPolling();
          if (s.status.ok) {
            notify.ok(tSrc("登录成功"), tSrc("账号 #") + s.status.accountId + " · " + s.status.message);
            await onSuccess();
          } else {
            notify.bad(tSrc("登录失败"), s.status.message);
          }
          return;
        }
        if (n > 120) { stopPolling(); toast.warn(tSrc("等待超时，可重新生成链接")); }
      } catch { /* 网络抖动忽略，下一轮再试 */ }
    }, 3000);
  }

  async function begin(): Promise<void> {
    starting.value = true;
    try {
      const r = await oauth.begin(mode.value);
      authUrl.value = r.url;
      redirectUri.value = r.redirectUri;
      pending.value = r.pending ?? 1;
      result.value = null;
      startedAt.value = Date.now();
      await copyText(r.url);
      if (mode.value === "auto") {
        window.open(r.url, "_blank", "noopener");
        startPolling();
        notify.info(tSrc("等待授权"), tSrc("浏览器完成登录后会自动收尾，无需粘贴。"));
      } else {
        notify.info(tSrc("链接已复制"), tSrc("浏览器打开 → 授权 → 把跳转后地址栏的整条地址复制回来粘贴。"));
      }
    } catch (e) {
      toast.error(errText(e));
    } finally {
      starting.value = false;
    }
  }

  async function checkNow(): Promise<void> {
    checking.value = true;
    try {
      const s = await oauth.status();
      pending.value = s.pending ?? 0;
      if (s.status && s.status.at * 1000 >= startedAt.value - 2000) {
        result.value = s.status;
        if (s.status.ok) {
          stopPolling();
          notify.ok(tSrc("登录成功"), s.status.message);
          await onSuccess();
        } else {
          toast.error(s.status.message);
        }
      } else {
        toast.info(tSrc("还没有接到回调，稍等或改用手动粘贴"));
      }
    } catch (e) {
      toast.error(errText(e));
    } finally {
      checking.value = false;
    }
  }

  async function cancel(): Promise<void> {
    stopPolling();
    try {
      await oauth.cancel();
      authUrl.value = "";
      pending.value = 0;
      result.value = null;
      toast.info(tSrc("已取消本次登录"));
    } catch (e) {
      toast.error(errText(e));
    }
  }

  /** 粘贴回调地址或纯 code */
  async function submitManual(): Promise<boolean> {
    const input = manualInput.value.trim();
    if (!input) { toast.warn(tSrc("先粘贴回调地址或授权码")); return false; }
    submitting.value = true;
    try {
      const r = await oauth.submit(input);
      result.value = r;
      if (r.ok) {
        notify.ok(tSrc("登录成功"), tSrc("账号 #") + r.accountId + " · " + r.message);
        manualInput.value = "";
        stopPolling();
        await onSuccess();
        return true;
      }
      return false;
    } catch (e) {
      toast.error(errText(e));
      result.value = { ok: false, message: errText(e), at: Math.floor(Date.now() / 1000) };
      return false;
    } finally {
      submitting.value = false;
    }
  }

  /** 导入 refresh_token：已存在的账号只更新令牌 */
  async function importRefreshToken(token: string): Promise<boolean> {
    if (!token.trim()) { toast.warn(tSrc("先粘贴 refresh_token")); return false; }
    try {
      const r = await call<{ id: number; created?: boolean }>("account.refreshToken", { refreshToken: token.trim() });
      toast.success((r.created ? tSrc("已新增账号 #") : tSrc("已更新账号 #")) + r.id);
      await onSuccess();
      return true;
    } catch (e) {
      toast.error(errText(e));
      return false;
    }
  }

  /** 导入 API Key */
  async function importApiKey(key: string, name: string): Promise<boolean> {
    if (!key.trim()) { toast.warn(tSrc("先粘贴 API Key")); return false; }
    try {
      const r = await call<{ id: number }>("account.create", { apiKey: key.trim(), name: name.trim() || undefined });
      toast.success(tSrc("已添加 API Key 账号 #") + r.id);
      await onSuccess();
      return true;
    } catch (e) {
      toast.error(errText(e));
      return false;
    }
  }

  onUnmounted(stopPolling);

  return {
    mode, authUrl, redirectUri, pending, polling, result, manualInput,
    starting, submitting, checking, stepCurrent, regionBlocked,
    begin, checkNow, cancel, submitManual, importRefreshToken, importApiKey
  };
}
