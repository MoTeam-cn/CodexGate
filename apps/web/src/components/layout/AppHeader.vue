<script setup lang="ts">
import { NButton, NMenu, NSpin, NTag, NTooltip } from "naive-ui";
import { useNetActivity } from "../../composables/useNetActivity";

/** 顶部栏：sticky 置顶，滚动不会带着跑；右上角带全局加载状态 */
const props = defineProps<{
  authed: boolean;
  isMobile: boolean;
  current: string;
  currentLabel: string;
  menuOptions: Array<{ key: string; label: string }>;
}>();

const emit = defineEmits<{
  (e: "go", key: string): void;
  (e: "open-drawer"): void;
  (e: "open-token"): void;
}>();

const { pending, active, label } = useNetActivity();
</script>

<template>
  <header class="app-header">
    <div class="app-header-row">
      <n-button v-if="isMobile && authed" quaternary circle size="small" @click="emit('open-drawer')">
        <template #icon><span style="font-size: 15px">☰</span></template>
      </n-button>

      <img src="/logo.svg" alt="CodexGate" class="brand-logo" />
      <strong style="font-size: 15px; letter-spacing: 0.3px">CodexGate</strong>
      <n-tag v-if="!isMobile" size="small" :bordered="false">v0.3</n-tag>
      <n-tag v-if="isMobile && authed" size="small" type="info" :bordered="false">{{ currentLabel }}</n-tag>

      <div style="flex: 1" />

      <n-tooltip placement="bottom">
        <template #trigger>
          <span class="net-indicator" :class="{ 'is-active': active }">
            <n-spin v-if="active" :size="12" />
            <span v-else class="net-dot" />
            <span class="net-text">{{ active ? pending : "" }}</span>
          </span>
        </template>
        {{ label }}
      </n-tooltip>

      <n-tag v-if="authed" size="small" type="success" :bordered="false">已登录</n-tag>
      <n-button v-if="authed" size="tiny" quaternary @click="emit('open-token')">密钥</n-button>
    </div>

    <div v-if="!isMobile && authed" class="app-header-nav">
      <n-menu
        mode="horizontal"
        :value="current"
        :options="menuOptions"
        :responsive="false"
        @update:value="(k: string) => emit('go', k)"
      />
    </div>
  </header>
</template>
