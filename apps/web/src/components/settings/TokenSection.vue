<script setup lang="ts">
import { NAlert, NInputNumber, NSpace, NSwitch, NTag } from "naive-ui";
import { useI18n } from "@/i18n/index.ts";

/**
 * 常用 · 令牌刷新。
 * 这里的三项都是热更：改完保存，服务端的巡检链式定时器下一轮就按新参数跑。
 */
defineProps<{ hot: Record<string, any>; onTouch: (k: string) => void }>();
const { t } = useI18n();
</script>

<template>
  <n-space vertical :size="12">
    <div class="row" style="gap: 14px; flex-wrap: wrap; align-items: flex-end">
      <div>
        <div class="field-label">{{ t("settings.tokenAutoRefresh") }}</div>
        <n-switch v-model:value="hot.tokenAutoRefresh" size="small" @update:value="onTouch('tokenAutoRefresh')">
          <template #checked>{{ t("common.enabled") }}</template>
          <template #unchecked>{{ t("common.disabled") }}</template>
        </n-switch>
      </div>
      <div style="width: 150px">
        <div class="field-label">{{ t("settings.tokenInterval") }}</div>
        <n-input-number
          :value="hot.tokenRefreshIntervalSec" :min="15" :step="15" size="small" style="width: 100%"
          @update:value="(v: number | null) => { hot.tokenRefreshIntervalSec = v; onTouch('tokenRefreshIntervalSec'); }"
        />
      </div>
      <div style="width: 150px">
        <div class="field-label">{{ t("settings.tokenLead") }}</div>
        <n-input-number
          :value="hot.tokenRefreshLeadSec" :min="60" :step="60" size="small" style="width: 100%"
          @update:value="(v: number | null) => { hot.tokenRefreshLeadSec = v; onTouch('tokenRefreshLeadSec'); }"
        />
      </div>
      <n-tag size="tiny" :bordered="false" type="info">hot</n-tag>
    </div>

    <n-alert type="info" :bordered="false">{{ t("settings.tokenHint") }}</n-alert>
  </n-space>
</template>
