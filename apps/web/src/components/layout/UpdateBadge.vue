<script setup lang="ts">
import { NButton, NModal, NTag, NTooltip } from "naive-ui";
import { computed, ref, watch } from "vue";
import { REPO, ackVersion, isAcked, useUpdateCheck } from "@/composables/useUpdateCheck.ts";
import { renderMarkdown } from "@/util/md.ts";
import { useI18n } from "@/i18n/index.ts";

/**
 * 顶栏版本号 + 更新提示。
 * 有新版时：进入面板**自动弹一次窗**（同一版本只弹一次），之后点顶栏黄色标签再看。
 */
const props = defineProps<{ version: string; compact?: boolean }>();

const { info, checking, hasUpdate, lastCheckedText, checkForUpdate } = useUpdateCheck();
const { t, locale } = useI18n();
const open = ref(false);

const notesHtml = computed(() => renderMarkdown(info.value?.notes ?? ""));
const publishedText = computed(() => {
  const p = info.value?.publishedAt;
  if (!p) return "";
  return new Date(p).toLocaleString(locale.value === "zh" ? "zh-CN" : "en-GB", { hour12: false, year: "numeric", month: "2-digit", day: "2-digit" });
});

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
    {{ checking ? t("common.loading") : "v" + version + " · " + lastCheckedText }}
  </n-tooltip>

  <n-tag v-else size="small" :bordered="false" type="warning" style="cursor: pointer" @click="show">
    {{ t("update.available", { v: info?.latest ?? "" }) }}
  </n-tag>

  <n-modal
    v-model:show="open"
    preset="card"
    :title="t('update.title')"
    :bordered="false"
    :style="{ maxWidth: '560px', width: '92vw' }"
    :segmented="{ content: true, footer: 'soft' }"
  >
    <div class="update-versions">
      <div class="update-version is-old">
        <span class="dim">{{ t("update.current") }}</span>
        <span class="mono">v{{ info?.current }}</span>
      </div>
      <span class="update-arrow">→</span>
      <div class="update-version is-new">
        <span class="dim">{{ t("update.latest") }}</span>
        <span class="mono">v{{ info?.latest }}</span>
      </div>
      <n-tag v-if="info?.tag && info.tag !== 'v' + info.latest" size="tiny" :bordered="false">{{ info.tag }}</n-tag>
    </div>

    <div class="update-meta">
      <span v-if="publishedText">{{ t("update.publishedAt", { d: publishedText }) }}</span>
      <span v-if="publishedText" class="dot">·</span>
      <span>{{ info?.via === "server" ? t("update.viaServer") : t("update.viaBrowser") }}</span>
    </div>

    <div v-if="notesHtml" class="md-body" v-html="notesHtml" />

    <div v-else class="md-body dim">{{ t("update.noNotes") }}</div>

    <div class="update-hint">
      {{ t("update.upgradeHint") }}
      <code>docker pull ghcr.io/moteam-cn/codexgate:latest</code>
    </div>

    <template #footer>
      <div class="row" style="justify-content: space-between; width: 100%">
        <n-button size="small" :loading="checking" @click="manualCheck">{{ t("update.recheck") }}</n-button>
        <n-button size="small" type="primary" tag="a" :href="info?.url ?? 'https://github.com/' + REPO" target="_blank" rel="noreferrer">
          {{ t("update.openGithub") }}
        </n-button>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.update-versions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}

.update-version {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 7px;
  border: 1px solid #23262f;
  background: #15171d;
}

.update-version.is-new {
  border-color: #4a3a12;
  background: #241d0c;
}

.update-version .mono {
  font-size: 13px;
  font-weight: 600;
  color: #eef2f8;
}

.update-version.is-new .mono {
  color: #ffcf70;
}

.update-arrow {
  color: #6f7a90;
  font-size: 14px;
}

.update-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: #8b93a7;
  margin-bottom: 10px;
}

.update-meta .dot {
  color: #4a5163;
}

.update-hint {
  margin-top: 10px;
  font-size: 11.5px;
  line-height: 1.7;
  color: #8b93a7;
}
</style>
