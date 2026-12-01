<script setup lang="ts">
import { NButton, NResult } from "naive-ui";

/** 404：地址里的 hash 不是已知页面。不用首页兜底，说清楚并给回去的路 */
const emit = defineEmits<{ (e: "home"): void }>();
</script>

<template>
  <n-result status="404" title="页面不存在" description="地址栏里的这个路径没有对应页面（可能是旧链接或拼错了）。">
    <template #footer>
      <n-button type="primary" @click="emit('home')">回到概览</n-button>
    </template>
  </n-result>
</template>
