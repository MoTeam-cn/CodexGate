<script setup lang="ts">
import { useI18n } from "@/i18n/index.ts";
import { NButton, NResult } from "naive-ui";

/**
 * 403：会话或票据不足以做这件事（口令被改过、票据被吊销、或服务端拒绝）。
 * 不做静默重试，直接把选择权给用户。
 */
defineProps<{ message?: string }>();
const { t } = useI18n();

const emit = defineEmits<{ (e: "login"): void }>();
</script>

<template>
  <n-result status="403" :title="t('err.forbiddenTitle')" :description="message || t('err.forbiddenDesc')">
    <template #footer>
      <n-button type="primary" @click="emit('login')">{{ t("err.relogin") }}</n-button>
    </template>
  </n-result>
</template>
