import { tSrc } from "../i18n/index.ts";
import { computed, ref } from "vue";

/**
 * 全局网络活动指示：接口请求进行中就推进顶部进度条。
 * 计数器是模块级单例，任何组件取到的都是同一份状态。
 */
const pending = ref(0);
const progress = ref(0);
let creepTimer: ReturnType<typeof setInterval> | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;

function startCreep(): void {
  if (creepTimer !== null) return;
  creepTimer = setInterval(() => {
    /* 越接近 90% 走得越慢，看起来像真在加载 */
    if (progress.value < 90) progress.value += (90 - progress.value) / 24;
  }, 120);
}

function stopCreep(): void {
  if (creepTimer !== null) { clearInterval(creepTimer); creepTimer = null; }
}

/** 请求开始 */
export function netBegin(): void {
  pending.value += 1;
  if (hideTimer !== null) { clearTimeout(hideTimer); hideTimer = null; }
  if (progress.value < 8) progress.value = 8;
  startCreep();
}

/** 请求结束（计数归零时补到 100% 再收起） */
export function netEnd(): void {
  pending.value = Math.max(0, pending.value - 1);
  if (pending.value > 0) return;
  stopCreep();
  progress.value = 100;
  hideTimer = setTimeout(() => { progress.value = 0; hideTimer = null; }, 320);
}

/** 视图切换等瞬时动作：给一个短促的脉冲，让用户知道在动 */
export function netPulse(): void {
  netBegin();
  setTimeout(netEnd, 220);
}

export function useNetActivity() {
  return {
    pending,
    progress,
    active: computed(() => pending.value > 0),
    label: computed(() => (pending.value > 0 ? tSrc("请求中 ") + pending.value : tSrc("空闲")))
  };
}
