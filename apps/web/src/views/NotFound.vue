<script setup lang="ts">
import { useI18n } from "@/i18n/index.ts";
import { NButton, NResult } from "naive-ui";

/** 404：地址里的 hash 不是已知页面。不用首页兜底，说清楚并给回去的路 */
const { t } = useI18n();

const emit = defineEmits<{ (e: "home"): void }>();
</script>

<template>
  <n-result status="404" :title="t('err.notFoundTitle')" :description="t('err.notFoundDesc')">
    <template #footer>
      <n-button type="primary" @click="emit('home')">{{ t("err.backToPanel") }}</n-button>
    </template>
  </n-result>
</template>
