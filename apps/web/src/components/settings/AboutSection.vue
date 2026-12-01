<script setup lang="ts">
import { tSrc } from "../../i18n/index.ts";
import { NButton, NSpace, NTag } from "naive-ui";
import { computed } from "vue";
import { REPO, useUpdateCheck } from "@/composables/useUpdateCheck.ts";

/**
 * 关于：版本、更新检查、仓库地址。
 * 检查本身由浏览器直接问 GitHub，结果在 localStorage 缓存 6 小时。
 */
const props = defineProps<{ version: string }>();

const { info, checking, hasUpdate, lastCheckedText, checkForUpdate } = useUpdateCheck();

const cacheHint = computed(() => {
  const v = info.value;
  if (!v) return tSrc("还没检查过（首次打开面板会自动查一次）");
  if (v.error) return tSrc("上次检查失败：") + v.error;
  const via = v.via === "server" ? tSrc("服务端出口") : tSrc("浏览器直连");
  return tSrc("上次检查 ") + lastCheckedText.value + "（" + via + tSrc("） · 6 小时内不再重复检查");
});
</script>

<template>
  <n-space vertical :size="10">
    <div class="row">
      <span class="field-label" style="margin: 0">{{ tSrc('当前版本') }}</span>
      <n-tag size="small" :bordered="false" class="mono">v{{ props.version }}</n-tag>
      <n-tag v-if="hasUpdate" size="small" :bordered="false" type="warning">{{ tSrc("有新版本 v") }}{{ info?.latest }}</n-tag>
    </div>

    <div class="row">
      <n-button size="small" :loading="checking" @click="checkForUpdate(props.version, true)">{{ tSrc('检查更新') }}</n-button>
      <n-button size="small" quaternary tag="a" :href="'https://github.com/' + REPO" target="_blank" rel="noreferrer">{{ tSrc("GitHub 仓库") }}</n-button>
      <n-button size="small" quaternary tag="a" :href="info?.url ?? 'https://github.com/' + REPO + '/releases'" target="_blank" rel="noreferrer">
        Releases
      </n-button>
    </div>

    <div class="dim" style="font-size: 11px">{{ cacheHint }}</div>

    <div v-if="hasUpdate" class="dim" style="font-size: 12px">{{ tSrc("最新版本 v") }}{{ info?.latest }}{{ tSrc("：拉新镜像（") }}<code>docker pull ghcr.io/moteam-cn/codexgate:latest</code>{{ tSrc("）或") }}<code>git pull</code> {{ tSrc('后重新') }} <code>npm --prefix web run build</code>。
    </div>
  </n-space>
</template>
