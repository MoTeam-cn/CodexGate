<script setup lang="ts">
import { NGi, NGrid } from "naive-ui";
import { restartLabelOf } from "@/labels";
import { tSrc } from "@/i18n/index.ts";

/** 需要重启才生效的配置：只读展示 + 值，改它请直接编辑 config.yaml */
defineProps<{ restart: Record<string, any>; configPath: string }>();
</script>

<template>
  <n-grid :cols="1" :x-gap="12" :y-gap="0" item-responsive>
    <n-gi v-for="(v, k) in restart" :key="k">
      <div class="row" style="justify-content: space-between; border-bottom: 1px solid #1e222b; padding: 5px 0">
        <span style="font-size: 12px">
          {{ restartLabelOf(k) }}<span class="dim mono" style="margin-left: 6px">{{ k }}</span>
        </span>
        <span class="mono" style="word-break: break-all; text-align: right; max-width: 55%">
          {{ typeof v === "object" ? JSON.stringify(v) : String(v) || "—" }}
        </span>
      </div>
    </n-gi>
  </n-grid>
  <div class="dim" style="font-size: 12px; margin-top: 8px">{{ tSrc("这些项修改后需要重启进程：编辑") }}<code>{{ configPath }}</code>{{ tSrc("的 restart 段，然后重启。") }}</div>
</template>
