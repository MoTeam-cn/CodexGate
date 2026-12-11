<script setup lang="ts">
import { NButton, NDropdown, NMenu, NSpin, NTag, NTooltip } from "naive-ui";
import UpdateBadge from "@/components/layout/UpdateBadge.vue";
import { useNetActivity } from "@/composables/useNetActivity";
import { useI18n, tSrc } from "@/i18n/index.ts";

/** 顶部栏：sticky 置顶，滚动不会带着跑；右上角带全局加载状态 */
const props = defineProps<{
  version: string;
  authed: boolean;
  isMobile: boolean;
  current: string;
  currentLabel: string;
  menuOptions: Array<{ key: string; label: string }>;
}>();

const emit = defineEmits<{
  (e: "go", key: string): void;
  (e: "open-drawer"): void;
  (e: "logout"): void;
}>();

const { pending, active, label } = useNetActivity();
const { t, locale, setLocale, locales } = useI18n();
/* 语言下拉在最右：手机端也不占地方 */
const langOptions = locales.map((l) => ({ label: l.label, key: l.value }));
</script>

<template>
  <header class="app-header">
    <div class="app-header-row">
      <n-button v-if="isMobile && authed" quaternary circle size="small" @click="emit('open-drawer')">
        <template #icon><span style="font-size: 15px">☰</span></template>
      </n-button>

      <img src="/logo.svg" alt="CodexGate" class="brand-logo" />
      <strong style="font-size: 15px; letter-spacing: 0.3px">CodexGate</strong>
      <UpdateBadge v-if="!isMobile" :version="version" />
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

      <n-tooltip placement="bottom">
        <template #trigger>
          <n-dropdown trigger="click" :options="langOptions" @select="(k: any) => setLocale(k)">
            <n-button size="tiny" quaternary>{{ locale === "zh" ? tSrc("中文") : "EN" }}</n-button>
          </n-dropdown>
        </template>
        {{ t("nav.language") }}
      </n-tooltip>

      <n-tag v-if="authed" size="small" type="success" :bordered="false">{{ t("auth.loggedIn") }}</n-tag>
      <n-button v-if="authed" size="tiny" quaternary @click="emit('logout')">{{ t("nav.logout") }}</n-button>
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
