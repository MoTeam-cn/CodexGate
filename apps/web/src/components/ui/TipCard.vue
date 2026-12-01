<script setup lang="ts">
import { NTag } from "naive-ui";

/**
 * tooltip 内容卡片（模板里用）。与渲染函数版 tipPanel() 共用同一套样式，
 * 所以面板里所有 tooltip 看起来一致：标题 + 彩色标签 + 加粗关键值。
 */
defineProps<{
  title?: string;
  tags?: Array<{ text: string; type?: "default" | "info" | "success" | "warning" | "error" }>;
  rows?: Array<{ label?: string; value: string; strong?: boolean; dim?: boolean }>;
  note?: string;
}>();
</script>

<template>
  <div class="tip-card">
    <div v-if="title" class="tip-title">{{ title }}</div>
    <div v-if="tags?.length" class="tip-tags">
      <n-tag v-for="(t, i) in tags" :key="i" size="tiny" :bordered="false" :type="t.type ?? 'default'">{{ t.text }}</n-tag>
    </div>
    <div v-for="(r, i) in rows ?? []" :key="'r' + i" class="tip-row">
      <span v-if="r.label" class="tip-label">{{ r.label }}</span>
      <span :class="['tip-value', r.strong ? 'is-strong' : '', r.dim ? 'is-dim' : '']">{{ r.value }}</span>
    </div>
    <div v-if="note" class="tip-note">{{ note }}</div>
  </div>
</template>
