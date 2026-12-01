<script setup lang="ts">
import { tableScrollX } from "@/table.ts";
import { h, onMounted, ref } from "vue";
import { NAlert, NButton, NCard, NDataTable, NEmpty, NSpace, NSpin, type DataTableColumns } from "naive-ui";
import { call, fmtTime } from "@/api";
import { bindingKindOf } from "@/labels";
import { useIsMobile } from "@/useMedia";
import { errText, toast } from "@/ui";

interface BindingRow { sessionKey: string; kind: string; accountId: number; createdAt: number; expiresAt: number; reason: string }

const isMobile = useIsMobile();
const rows = ref<BindingRow[]>([]);
const loading = ref(true);

async function load() {
  loading.value = true;
  try {
    const d = await call<{ bindings: BindingRow[] }>("sticky");
    rows.value = d.bindings;
  } catch (e) {
    toast.error(errText(e));
  } finally {
    loading.value = false;
  }
}

const columns: DataTableColumns<BindingRow> = [
  { title: "会话键", key: "sessionKey", minWidth: 240, render: (r) => h("span", { class: "mono" }, r.sessionKey.slice(0, 56)) },
  { title: "类型", key: "kind", width: 110, render: (r) => bindingKindOf(r.kind) },
  { title: "账号", key: "accountId", width: 78 },
  { title: "创建", key: "createdAt", width: 160, render: (r) => fmtTime(r.createdAt) },
  { title: "过期", key: "expiresAt", width: 160, render: (r) => fmtTime(r.expiresAt) },
  { title: "来源", key: "reason", width: 110, render: (r) => (r.reason === "pick" ? "调度分配" : r.reason === "reuse" ? "复用" : r.reason === "turn_state" ? "轮次状态" : r.reason) }
];
const scrollX = tableScrollX(columns as any);


onMounted(load);
</script>

<style scoped>
/* 同 Accounts：这里只量宽度/裁溢出，横向滚动交给表格自己 */
.table-holder {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
}
</style>

<template>
  <div class="page">
    <n-card size="small">
      <n-alert type="info" :bordered="false">
        思考链密文与账号强绑定。「严格」模式下绑定账号不可用会直接返回 409，绝不悄悄换号；
        「剔除历史」模式才允许换号并丢弃历史思考链。
      </n-alert>
      <n-space style="margin-top: 10px">
        <n-button size="small" :loading="loading" @click="load">刷新</n-button>
        <span class="dim" style="font-size: 12px">共 {{ rows.length }} 条</span>
      </n-space>
    </n-card>

    <n-card size="small">
      <n-spin v-if="loading" style="display: block; margin: 30px auto" />
      <n-empty v-else-if="!rows.length" description="还没有会话绑定（发过请求后才会产生）" style="padding: 30px 0" />

      <div v-else-if="!isMobile" class="table-holder">
  <n-data-table
          :columns="columns"
          :data="rows"
          :bordered="false"
          size="small"
          :row-key="(r: BindingRow) => r.sessionKey"
          :max-height="560"
          :scroll-x="scrollX"
        />
</div>

      <n-space v-else vertical :size="8">
        <n-card v-for="r in rows" :key="r.sessionKey" size="small" embedded>
          <div class="mono" style="font-size: 11px; word-break: break-all">{{ r.sessionKey.slice(0, 48) }}</div>
          <div class="dim" style="font-size: 11px; margin-top: 4px">
            账号 #{{ r.accountId }} · {{ bindingKindOf(r.kind) }} · 过期 {{ fmtTime(r.expiresAt) }}
          </div>
        </n-card>
      </n-space>
    </n-card>
  </div>
</template>
