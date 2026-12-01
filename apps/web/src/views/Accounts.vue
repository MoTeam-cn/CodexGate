<script setup lang="ts">
import { NButton, NCard, NDataTable, NEmpty, NSpace, NSpin, NTag } from "naive-ui";
import { computed, ref } from "vue";
import type { AccountRow } from "../api";
import AccountDetailModal from "../components/accounts/AccountDetailModal.vue";
import AccountMobileList from "../components/accounts/AccountMobileList.vue";
import AddAccountModal from "../components/accounts/AddAccountModal.vue";
import ProbeModal from "../components/accounts/ProbeModal.vue";
import { accountColumns } from "../columns/accounts";
import { useAccounts } from "../composables/useAccounts";
import { useElementWidth } from "../composables/useElementWidth";
import { useIsMobile } from "../useMedia";

/* 逻辑全在 composable / columns / 子组件里，这里只做拼装 */
const isMobile = useIsMobile();
const { rows, probes, loading, busy, activeCount, load, refreshUsage, revive, remove } = useAccounts();

const addOpen = ref(false);
const detailId = ref<number | null>(null);
const probeModal = ref<InstanceType<typeof ProbeModal> | null>(null);

const detail = computed(() => rows.value.find((r) => r.id === detailId.value) ?? null);

/* 表格容器宽度：>=1080 时操作列全平铺，窄屏才收进「⋯」 */
const tableWrap = ref<HTMLElement | null>(null);
const { width: wrapWidth } = useElementWidth(tableWrap);
const wide = computed(() => wrapWidth.value >= 1080);

const columns = computed(() => accountColumns({
  isBusy: busy.is,
  probes: () => probes.value,
  wide: () => wide.value,
  onDetail: (row) => (detailId.value = row.id),
  onProbe: (row) => probeModal.value?.openForAccount(row, probes.value[row.id]),
  onUsage: (row) => void refreshUsage(row.id),
  onRevive: (row) => void revive(row),
  onRemove: (row) => void remove(row)
}));

function openProbe(row: AccountRow): void {
  probeModal.value?.openForAccount(row, probes.value[row.id]);
}
</script>

<template>
  <div class="page">
    <n-card size="small" title="号池">
      <template #header-extra>
        <n-space :size="8">
          <n-tag size="small" :bordered="false" type="success">{{ activeCount }} / {{ rows.length }} 可用</n-tag>
          <n-button size="tiny" :loading="busy.is('usage.all')" @click="refreshUsage()">刷新全部额度</n-button>
          <n-button size="tiny" quaternary @click="load()">刷新列表</n-button>
          <n-button size="tiny" type="primary" @click="addOpen = true">添加账号</n-button>
        </n-space>
      </template>

      <n-spin v-if="loading" style="display: block; margin: 30px auto" />
      <n-empty v-else-if="!rows.length" description="还没有账号，点右上角「添加账号」" style="padding: 30px 0" />

      <div v-else-if="!isMobile" ref="tableWrap">
      <n-data-table
        :columns="columns"
        :data="rows"
        :bordered="false"
        size="small"
        :row-key="(r: AccountRow) => r.id"
        :max-height="560"
        :scroll-x="wide ? 1080 : 1000"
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
