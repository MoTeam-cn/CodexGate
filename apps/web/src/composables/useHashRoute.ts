import { onMounted, onUnmounted, ref } from "vue";

/**
 * 极简哈希路由：#/accounts 这种。
 * 用 hash 而不是 history，刷新页面不会 404、也不用后端配合；
 * 只做"当前视图"这一件事，不引 vue-router（面板就 7 个页面）。
 */
export function useHashRoute(keys: string[], fallback: string) {
  const current = ref(fallback);

  function read(): string {
    const raw = (window.location.hash || "").replace(/^#\/?/, "").trim();
    const key = raw.split("?")[0] ?? "";
    return keys.includes(key) ? key : fallback;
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
    /* 首次进来没 hash 时补一个，避免地址栏光秃秃 */
    if (!window.location.hash) window.location.replace("#/" + current.value);
  });

  onUnmounted(() => window.removeEventListener("hashchange", sync));

  return { current, go, sync };
}
