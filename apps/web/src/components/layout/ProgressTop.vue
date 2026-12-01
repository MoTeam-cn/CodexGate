<script setup lang="ts">
import { useNetActivity } from "../../composables/useNetActivity";
import { useScrollProgress } from "../../composables/useScrollProgress";

/** 顶部固定进度条：细的一条是页面滚动位置，亮的那条是请求/资源加载进度 */
const { percent } = useScrollProgress();
const { progress, active } = useNetActivity();
</script>

<template>
  <div class="progress-top">
    <div class="progress-scroll" :style="{ width: percent + '%' }" />
    <div
      class="progress-net"
      :class="{ 'is-active': active, 'is-done': progress >= 100 }"
      :style="{ width: progress + '%', opacity: progress > 0 ? 1 : 0 }"
    />
  </div>
</template>
