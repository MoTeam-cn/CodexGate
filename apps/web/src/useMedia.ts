import { onMounted, onUnmounted, ref } from "vue";

/** 响应式断点：手机/窄窗口时切换成卡片布局与抽屉导航 */
export function useIsMobile(breakpoint = 768) {
  const isMobile = ref(false);
  let mql: MediaQueryList | null = null;
  const update = () => { isMobile.value = mql ? mql.matches : window.innerWidth < breakpoint; };
  onMounted(() => {
    mql = window.matchMedia("(max-width: " + breakpoint + "px)");
    update();
    mql.addEventListener("change", update);
    window.addEventListener("resize", update);
  });
  onUnmounted(() => {
    mql?.removeEventListener("change", update);
    window.removeEventListener("resize", update);
  });
  return isMobile;
}
