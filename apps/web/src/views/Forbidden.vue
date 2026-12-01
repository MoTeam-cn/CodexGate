<script setup lang="ts">
import { NButton, NResult } from "naive-ui";

/**
 * 403：会话或票据不足以做这件事（口令被改过、票据被吊销、或服务端拒绝）。
 * 不做静默重试，直接把选择权给用户。
 */
defineProps<{ message?: string }>();
const emit = defineEmits<{ (e: "login"): void }>();
</script>

<template>
  <n-result status="403" title="没有访问权限" :description="message || '当前会话没有权限做这个操作（口令可能已被修改，或票据已吊销）。'">
    <template #footer>
      <n-button type="primary" @click="emit('login')">重新登录</n-button>
    </template>
  </n-result>
</template>
