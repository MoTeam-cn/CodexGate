import { tSrc } from "../i18n/index.ts";
import { onUnmounted, ref, watch, type Ref } from "vue";

/**
 * 监听某个元素的宽度，用来做空间够就平铺、不够才折叠的决定。
 * 传 ref 也行，传 null 就等元素挂上再绑。
 */
export function useElementWidth(target: Ref<HTMLElement | null | undefined>) {
  const width = ref(0);
  let observer: ResizeObserver | null = null;

  function bind(el: HTMLElement | null | undefined): void {
    if (!el) return;
    observer?.disconnect();
    observer = new ResizeObserver((entries) => {
      for (const e of entries) width.value = Math.round(e.contentRect.width);
    });
    observer.observe(el);
    width.value = Math.round(el.getBoundingClientRect().width);
  }

  if (target.value) bind(target.value);
  watch(target, (el) => bind(el ?? null));

  onUnmounted(() => observer?.disconnect());

  return { width };
}
