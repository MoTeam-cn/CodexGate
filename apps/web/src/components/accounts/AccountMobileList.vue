<script setup lang="ts">
import { useI18n, tSrc } from "@/i18n/index.ts";
import { NButton, NCard, NEmpty, NSpace, NSpin, NTag, NTooltip } from "naive-ui";
import TipCard from "@/components/ui/TipCard.vue";
import type { AccountRow, ProbeRow } from "@/api";
import { authModeOf, creditsText, fmtShort, planText, resetText, statusOf, tokenStateOf, tzName } from "@/labels";

/** 手机端号池卡片：一行标签概览，细节进 tooltip，避免卡片又高又挤 */
const props = defineProps<{
  rows: AccountRow[];
  loading: boolean;
  probes: Record<number, ProbeRow>;
  isBusy: (key: string) => boolean;
}>();

const emit = defineEmits<{
  (e: "detail", row: AccountRow): void;
  (e: "probe", row: AccountRow): void;
  (e: "usage", row: AccountRow): void;
  (e: "revive", row: AccountRow): void;
  (e: "remove", row: AccountRow): void;
  (e: "refreshToken", row: AccountRow): void;
}>();
const { t } = useI18n();

const statusTagOf = (row: AccountRow) => statusOf(row.status);

function windowTip(row: AccountRow, kind: "primary" | "secondary") {
  const w = row.usage?.[kind];
  const label = kind === "primary" ? tSrc("5H 额度") : tSrc("7D 额度");
  if (!w) return { title: label, rows: [{ label: tSrc("状态"), value: tSrc("还没有用量数据"), dim: true }] };
  const used = w.usedPercent ?? 0;
  return {
    title: label,
    tags: [
      { text: tSrc("已用 ") + used + "%", type: used >= 95 ? "error" : used >= 80 ? "warning" : "success" },
      { text: tSrc("窗口 ") + (w.windowSec ? Math.round(w.windowSec / 3600) + tSrc(" 小时") : "—"), type: "info" }
    ],
    rows: [
      { label: tSrc("重置"), value: fmtShort(w.resetAt), strong: true },
      { label: tSrc("时区"), value: tzName(), dim: true },
      { label: tSrc("距现在"), value: resetText(w.resetAt), strong: true }
    ]
  } as const;
}
</script>

<template>
  <n-spin v-if="loading" style="display: block; margin: 30px auto" />
  <n-empty v-else-if="!rows.length" :description="tSrc('还没有账号，点右上角「添加账号」')" style="padding: 30px 0" />

  <n-space v-else vertical :size="10">
    <n-card v-for="row in rows" :key="row.id" size="small" embedded>
      <div class="row" style="justify-content: space-between; align-items: flex-start">
        <div style="min-width: 0">
          <div class="cell-line">
            <span style="font-weight: 600">{{ row.name || row.email || tSrc("未命名") }}</span>
            <span class="dim">#{{ row.id }}</span>
          </div>
          <div class="cell-line dim" style="font-size: 11px">
            <span>{{ planText(row.planType) }}</span>
            <span>·</span>
            <span>{{ authModeOf(row.authMode) }}</span>
          </div>
        </div>
        <n-tag size="small" :bordered="false" :type="statusTagOf(row).type">{{ statusTagOf(row).text }}</n-tag>
        <n-tag v-if="row.token" size="tiny" :bordered="false" :type="tokenStateOf(row.token.state).type">
          {{ t("account.col.token") }} · {{ tokenStateOf(row.token.state).text }}
        </n-tag>
      </div>

      <div v-if="row.usage" class="cell-line" style="margin-top: 8px">
        <n-tooltip placement="top">
          <template #trigger>
            <n-tag size="tiny" :bordered="false" type="info">
              5H · {{ Math.round((row.usage.primary.usedPercent ?? 0) * 10) / 10 }}% · {{ resetText(row.usage.primary.resetAt) }}
            </n-tag>
          </template>
          <TipCard v-bind="windowTip(row, 'primary')" />
        </n-tooltip>
        <n-tooltip placement="top">
          <template #trigger>
            <n-tag size="tiny" :bordered="false" type="info">
              7D · {{ Math.round((row.usage.secondary.usedPercent ?? 0) * 10) / 10 }}% · {{ resetText(row.usage.secondary.resetAt) }}
            </n-tag>
          </template>
          <TipCard v-bind="windowTip(row, 'secondary')" />
        </n-tooltip>
        <n-tag size="tiny" :bordered="false" :type="creditsText(row.usage, row.creditsBalance).type">
          {{ creditsText(row.usage, row.creditsBalance).text }}
        </n-tag>
        <n-tag v-if="row.usage.allowed === false" size="tiny" :bordered="false" type="error">{{ tSrc('不可调用') }}</n-tag>
        <n-tag v-else-if="row.usage.limitReached" size="tiny" :bordered="false" type="warning">{{ tSrc('已达上限') }}</n-tag>
      </div>

      <n-space style="margin-top: 10px" :size="6">
        <n-button size="tiny" @click="emit('detail', row)">{{ t("account.action.detail") }}</n-button>
        <n-button size="tiny" @click="emit('probe', row)">{{ t("account.action.probe") }}</n-button>
        <n-button size="tiny" :loading="isBusy('usage:' + row.id)" @click="emit('usage', row)">{{ t("account.col.credits") }}</n-button>
        <n-button v-if="row.token?.refreshable" size="tiny" quaternary :loading="isBusy('token:' + row.id)" @click="emit('refreshToken', row)">
          {{ t("account.action.refreshToken") }}
        </n-button>
        <n-button size="tiny" @click="emit('revive', row)">{{ t("account.action.revive") }}</n-button>
        <n-button size="tiny" type="error" ghost @click="emit('remove', row)">{{ t("common.delete") }}</n-button>
      </n-space>
    </n-card>
  </n-space>
</template>
