import { onMounted, onUnmounted, ref } from "vue";

/**
 * 极简哈希路由：#/accounts 这种。
 *
 * 刷新页面不会 404、也不用后端配合。**未知路由一律返回 null**，
 * 由 App 渲染 404 页 —— 绝不偷偷回退到首页（那样用户会以为路径有效）。
 */
export function useHashRoute(keys: string[], fallback: string) {
  /** 当前路由；null = 地址栏里的 hash 不是已知页面 */
  const current = ref<string | null>(fallback);

  function read(): string | null {
    const raw = (window.location.hash || "").replace(/^#\/?/, "").trim();
    const key = raw.split("?")[0] ?? "";
    if (!key) return fallback;
    return keys.includes(key) ? key : null;
  }

  function sync(): void {
    current.value = read();
  }

  function go(key: string): void {
    if (!keys.includes(key)) return;
    if (window.location.hash !== "#/" + key) window.location.hash = "#/" + key;
    current.value = key;
  }

  onMounted(() => {
    sync();
    window.addEventListener("hashchange", sync);
    if (!window.location.hash) window.location.replace("#/" + fallback);
  });

  onUnmounted(() => window.removeEventListener("hashchange", sync));

  return { current, go, sync };
}
