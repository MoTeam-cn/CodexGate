<script setup lang="ts">
import { NAlert, NRadio, NRadioGroup, NSpace } from "naive-ui";
import { useI18n } from "@/i18n/index.ts";

/**
 * 常用 · 兼容性：非流式请求怎么办。
 * 上游（codex backend）只做流式，这里决定"客户端没带 stream:true 时"网关的态度。
 */
defineProps<{ hot: Record<string, any>; onTouch: (k: string) => void }>();
const { t } = useI18n();
</script>

<template>
  <n-space vertical :size="10">
    <div>
      <div class="field-label">{{ t("settings.streamPolicy") }}</div>
      <n-radio-group
        :value="hot.streamPolicy"
        size="small"
        @update:value="(v: string) => { hot.streamPolicy = v; onTouch('streamPolicy'); }"
      >
        <n-space :size="16">
          <n-radio value="reject">{{ t("settings.streamPolicyReject") }}</n-radio>
          <n-radio value="aggregate">{{ t("settings.streamPolicyAggregate") }}</n-radio>
        </n-space>
      </n-radio-group>
    </div>
    <n-alert type="info" :bordered="false">{{ t("settings.streamPolicyHint") }}</n-alert>
  </n-space>
</template>
