import { tSrc } from "./i18n/index.ts";
import { computed, ref } from "vue";

/**
 * 按 key 的加载态。每个按钮/动作给一个独立 key（带上 id），
 * 避免点一个按钮，全页按钮都在转。
 */
export function useBusy() {
  const keys = ref<string[]>([]);
  const is = (k: string) => keys.value.includes(k);
  const anyOf = (...ks: string[]) => ks.some((k) => keys.value.includes(k));
  const set = (k: string, on: boolean) => {
    const has = keys.value.includes(k);
    if (on && !has) keys.value = [...keys.value, k];
    else if (!on && has) keys.value = keys.value.filter((x) => x !== k);
  };
  const run = async <T>(k: string, fn: () => Promise<T>): Promise<T | undefined> => {
    set(k, true);
    try {
      return await fn();
    } finally {
      set(k, false);
    }
  };
  return { keys, is, anyOf, set, run, size: computed(() => keys.value.length) };
}
