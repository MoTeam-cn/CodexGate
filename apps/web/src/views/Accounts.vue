<script setup lang="ts">
import { NButton, NCard, NDataTable, NEmpty, NSpace, NSpin, NTag } from "naive-ui";
import { computed, ref } from "vue";
import type { AccountRow } from "@/api";
import AccountDetailModal from "@/components/accounts/AccountDetailModal.vue";
import AccountMobileList from "@/components/accounts/AccountMobileList.vue";
import AddAccountModal from "@/components/accounts/AddAccountModal.vue";
import ProbeModal from "@/components/accounts/ProbeModal.vue";
import { accountColumns } from "@/columns/accounts";
import { useAccounts } from "@/composables/useAccounts";
import { useElementWidth } from "@/composables/useElementWidth";
import { useIsMobile } from "@/useMedia";
import { tableScrollX } from "@/table.ts";
import { useI18n } from "@/i18n/index.ts";

/* 逻辑全在 composable / columns / 子组件里，这里只做拼装 */
const isMobile = useIsMobile();
const { t } = useI18n();
const { rows, probes, loading, busy, activeCount, load, refreshUsage, refreshToken, revive, remove } = useAccounts();

const addOpen = ref(false);
const detailId = ref<number | null>(null);
const probeModal = ref<InstanceType<typeof ProbeModal> | null>(null);

const detail = computed(() => rows.value.find((r) => r.id === detailId.value) ?? null);

/* 表格容器宽度：>=1080 时操作列全平铺，窄屏才收进「⋯」 */
const tableWrap = ref<HTMLElement | null>(null);
const { width: wrapWidth } = useElementWidth(tableWrap);
const wide = computed(() => wrapWidth.value >= 1080);

/**
 * 横向滚动只允许出现在表格自己身上。
 * 之前 scroll-x 写死 1080，而列宽加起来早就超过它了 ——
 * 结果外层容器被撑出第二条滚动条，而且表格里永远滑不到最右（右侧固定列盖住内容）。
 * 这里按真实列宽算，别写死。
 */
const scrollX = computed(() => tableScrollX(columns.value as any));

const columns = computed(() => accountColumns({
  isBusy: busy.is,
  probes: () => probes.value,
  wide: () => wide.value,
  onDetail: (row) => (detailId.value = row.id),
  onProbe: (row) => probeModal.value?.openForAccount(row, probes.value[row.id]),
  onUsage: (row) => void refreshUsage(row.id),
  onRefreshToken: (row) => void refreshToken(row),
  onRevive: (row) => void revive(row),
  onRemove: (row) => void remove(row)
}));

function openProbe(row: AccountRow): void {
  probeModal.value?.openForAccount(row, probes.value[row.id]);
}
</script>

<style scoped>
/* 表格自己滚（n-data-table 内部），这里只负责量宽度，绝不再产生第二条横向滚动条 */
.table-holder {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
}
</style>

<template>
  <div class="page">
    <n-card size="small" :title="t('account.pool')">
      <template #header-extra>
        <n-space :size="8">
          <n-tag size="small" :bordered="false" type="success">{{ t("account.available", { a: activeCount, b: rows.length }) }}</n-tag>
          <n-button size="tiny" :loading="busy.is('usage.all')" @click="refreshUsage()">{{ t("account.refreshAllUsage") }}</n-button>
          <n-button size="tiny" quaternary @click="load()">{{ t("account.refreshList") }}</n-button>
          <n-button size="tiny" type="primary" @click="addOpen = true">{{ t("account.add") }}</n-button>
        </n-space>
      </template>

      <n-spin v-if="loading" style="display: block; margin: 30px auto" />
      <n-empty v-else-if="!rows.length" :description="t('account.empty')" style="padding: 30px 0" />

      <div v-else-if="!isMobile" ref="tableWrap" class="table-holder">
      <n-data-table
        :columns="columns"
        :data="rows"
        :bordered="false"
        size="small"
        :row-key="(r: AccountRow) => r.id"
        :max-height="560"
        :scroll-x="scrollX"
      />
      </div>

      <AccountMobileList
        v-if="isMobile"
        :rows="rows"
        :loading="loading"
        :probes="probes"
        :is-busy="busy.is"
        @detail="detailId = $event.id"
        @probe="openProbe"
        @usage="refreshUsage($event.id)"
        @refresh-token="refreshToken($event)"
        @revive="revive($event)"
        @remove="remove($event)"
      />
    </n-card>

    <AddAccountModal v-model:show="addOpen" :on-added="() => load(true)" />
    <ProbeModal ref="probeModal" :reload="() => load(true)" />
    <AccountDetailModal
      :account="detail"
      :show="detail !== null"
      :busy-usage="busy.is('usage:' + (detailId ?? 0))"
      :on-refresh-usage="refreshUsage"
      :on-close="() => (detailId = null)"
    />
  </div>
</template>
