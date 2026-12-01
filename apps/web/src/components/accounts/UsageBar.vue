<script setup lang="ts">
import { tSrc } from "../../i18n/index.ts";
import { computed } from "vue";
import { NProgress } from "naive-ui";
import { durationText, relativeText } from "@/labels";
import type { AccountUsage } from "@/api";

/** 一条额度窗口：百分比 + 窗口时长 + 剩余重置时间（表格/卡片/详情共用） */
const props = defineProps<{
  win: AccountUsage["primary"] | undefined;
  label: string;
  compact?: boolean;
}>();

const used = computed(() => props.win?.usedPercent ?? 0);
const status = computed(() => (used.value >= 95 ? "error" : used.value >= 80 ? "warning" : "success"));
const sub = computed(() => props.label + tSrc(" · 已用 ") + Math.round(used.value * 10) / 10 + "% · " + durationText(props.win?.windowSec ?? null));
</script>

<template>
  <div v-if="!win || win.usedPercent === null" class="dim">—</div>
  <div v-else>
    <div class="dim" :style="{ fontSize: compact ? '11px' : '12px' }">{{ sub }}</div>
    <n-progress
      type="line"
      :percentage="Math.min(100, used)"
      :height="compact ? 6 : 8"
      :show-indicator="false"
      :status="status"
      style="margin-top: 2px"
    />
    <div class="dim" :style="{ fontSize: compact ? '11px' : '12px' }">
      {{ relativeText(win.resetAt) }}{{ tSrc("重置") }}</div>
  </div>
</template>
