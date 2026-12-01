import { onMounted, onUnmounted, ref } from "vue";

/**
 * 页面滚动进度（0~100），用于顶部那条细进度线。
 * 挂在 window 上监听，取 document.scrollingElement 计算；rAF 节流避免每帧写 DOM。
 */
export function useScrollProgress() {
  const percent = ref(0);
  let ticking = false;

  function compute(): void {
    const el = document.scrollingElement as HTMLElement | null;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    percent.value = max <= 0 ? 0 : Math.min(100, Math.max(0, (el.scrollTop / max) * 100));
  }

  function onScroll(): void {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => { compute(); ticking = false; });
  }

  onMounted(() => {
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    compute();
  });

  onUnmounted(() => {
    window.removeEventListener("scroll", onScroll);
    window.removeEventListener("resize", onScroll);
  });

  return { percent, recompute: compute };
}
