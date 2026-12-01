<script setup lang="ts">
import { NButton, NCard, NModal, NSpin, NTag, NTooltip } from "naive-ui";
import { ref } from "vue";
import { REPO, useUpdateCheck } from "@/composables/useUpdateCheck.ts";

/**
 * 顶栏版本号 + 更新提示。
 * 有新版时标签变黄、可点开详情；没有就只是一个安静的小版本号。
 */
defineProps<{ version: string; compact?: boolean }>();

const { info, checking, hasUpdate, lastCheckedText, checkForUpdate } = useUpdateCheck();
const open = ref(false);

async function manualCheck(): Promise<void> {
  await checkForUpdate(info.value?.current ?? "", true);
}
</script>

<template>
  <n-tooltip v-if="!hasUpdate" placement="bottom">
    <template #trigger>
      <n-tag size="small" :bordered="false" class="mono">v{{ version }}</n-tag>
    </template>
    {{ checking ? "正在检查更新…" : "版本 " + version + " · 上次检查 " + lastCheckedText }}
  </n-tooltip>

  <n-tag v-else size="small" :bordered="false" type="warning" style="cursor: pointer" @click="open = true">
    可更新 v{{ info?.latest }}
  </n-tag>

  <n-modal v-model:show="open" preset="card" title="发现新版本" :style="{ maxWidth: '520px', width: '92vw' }">
    <div class="row" style="gap: 8px; margin-bottom: 10px">
      <n-tag size="small" :bordered="false">当前 v{{ info?.current }}</n-tag>
      <span class="dim">→</span>
      <n-tag size="small" :bordered="false" type="warning">最新 v{{ info?.latest }}</n-tag>
      <n-tag v-if="info?.tag" size="small" :bordered="false">{{ info?.tag }}</n-tag>
    </div>

    <div v-if="info?.publishedAt" class="dim" style="font-size: 12px; margin-bottom: 8px">
      发布于 {{ new Date(info.publishedAt).toLocaleString("zh-CN", { hour12: false }) }}
    </div>

    <pre v-if="info?.notes" class="release-notes">{{ info.notes }}</pre>

    <n-alert v-if="info?.error" type="warning" :bordered="false" style="margin-top: 8px">
      {{ info.error }}
    </n-alert>

    <div class="dim" style="font-size: 11px; margin-top: 10px">
      检查结果缓存 6 小时（GitHub 未登录限额 60 次/小时）。升级方式：拉新镜像或 <code>git pull</code> 后重新构建。
    </div>

    <template #footer>
      <div class="row" style="justify-content: space-between">
        <n-button size="small" :loading="checking" @click="manualCheck">重新检查</n-button>
        <n-button size="small" type="primary" tag="a" :href="info?.url ?? 'https://github.com/' + REPO" target="_blank" rel="noreferrer">
          去 GitHub
        </n-button>
      </div>
    </template>
  </n-modal>
</template>
