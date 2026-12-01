<script setup lang="ts">
import { NButton, NModal, NTag, NTooltip } from "naive-ui";
import { ref, watch } from "vue";
import { REPO, ackVersion, isAcked, useUpdateCheck } from "@/composables/useUpdateCheck.ts";

/**
 * 顶栏版本号 + 更新提示。
 * 有新版时：进入面板**自动弹一次窗**（同一版本只弹一次，点过就不再糊脸），
 * 之后想看就点顶栏那个黄色标签。
 */
defineProps<{ version: string; compact?: boolean }>();

const { info, checking, hasUpdate, lastCheckedText, checkForUpdate } = useUpdateCheck();
const open = ref(false);

watch(
  hasUpdate,
  (yes) => {
    if (yes && !isAcked(info.value?.latest)) {
      open.value = true;
      ackVersion(info.value?.latest);
    }
  },
  { immediate: true }
);

function show(): void {
  open.value = true;
  ackVersion(info.value?.latest);
}

async function manualCheck(): Promise<void> {
  await checkForUpdate(info.value?.current ?? "", true);
  if (hasUpdate.value && !isAcked(info.value?.latest)) {
    open.value = true;
    ackVersion(info.value?.latest);
  }
}
</script>

<template>
  <n-tooltip v-if="!hasUpdate" placement="bottom">
    <template #trigger>
      <n-tag size="small" :bordered="false" class="mono">v{{ version }}</n-tag>
    </template>
    {{ checking ? "正在检查更新…" : "版本 " + version + " · 上次检查 " + lastCheckedText }}
  </n-tooltip>

  <n-tag v-else size="small" :bordered="false" type="warning" style="cursor: pointer" @click="show">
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

    <div class="dim" style="font-size: 11px; margin-top: 10px">
      升级：拉新镜像（<code>docker pull ghcr.io/moteam-cn/codexgate:latest</code>）或
      <code>git pull</code> 后重新构建。检查结果缓存 6 小时。
      <span v-if="info?.via === 'server'">数据源：服务端出口</span>
      <span v-else>数据源：浏览器直连</span>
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
