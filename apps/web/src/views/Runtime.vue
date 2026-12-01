<script setup lang="ts">
import { tSrc } from "../i18n/index.ts";
import { h, onMounted, onUnmounted, ref } from "vue";
import { NButton, NCard, NDataTable, NEmpty, NSpace, NSpin, NSwitch, NTag, type DataTableColumns } from "naive-ui";
import { call, fmtTime } from "@/api";
import { levelOf } from "@/labels";
import { useIsMobile } from "@/useMedia";
import { errText, toast } from "@/ui";

interface RuntimeRow { ts: number; level: string; msg: string }

const isMobile = useIsMobile();
const rows = ref<RuntimeRow[]>([]);
const loading = ref(true);
const auto = ref(true);
let timer: number | null = null;

async function load() {
  try {
    const d = await call<{ logs: RuntimeRow[] }>("runtimeLogs");
    rows.value = d.logs;
  } catch (e) {
    toast.error(errText(e));
  } finally {
    loading.value = false;
  }
}

function syncTimer() {
  if (timer !== null) { window.clearInterval(timer); timer = null; }
  if (auto.value) timer = window.setInterval(() => { void load(); }, 5000);
}

const columns: DataTableColumns<RuntimeRow> = [
  { title: tSrc("时间"), key: "ts", width: 168, render: (r) => h("span", { class: "mono" }, fmtTime(r.ts)) },
  {
    title: tSrc("级别"), key: "level", width: 88,
    render: (r) => h(NTag, {
      size: "small", bordered: false,
      type: levelOf(r.level).type
    }, { default: () => levelOf(r.level).text })
  },
  { title: tSrc("内容"), key: "msg", minWidth: 380, render: (r) => h("span", { class: "mono" }, r.msg) }
];

onMounted(async () => { await load(); syncTimer(); });
onUnmounted(() => { if (timer !== null) window.clearInterval(timer); });
</script>

<template>
  <div class="page">
    <n-card size="small">
      <n-space align="center">
        <n-button size="small" :loading="loading" @click="load">{{ tSrc('刷新') }}</n-button>
        <span class="row" style="gap: 6px">
          <n-switch v-model:value="auto" size="small" @update:value="syncTimer" />
          <span class="dim" style="font-size: 12px">{{ tSrc('每 5s 自动刷新') }}</span>
        </span>
        <span class="dim" style="font-size: 12px">{{ tSrc("最近") }}{{ rows.length }}{{ tSrc("条") }}</span>
      </n-space>
    </n-card>

    <n-card size="small">
      <n-spin v-if="loading && !rows.length" style="display: block; margin: 30px auto" />
      <n-empty v-else-if="!rows.length" :description="tSrc('暂无运行日志')" style="padding: 30px 0" />

      <n-data-table
        v-else-if="!isMobile"
        :columns="columns"
        :data="rows"
        :bordered="false"
        size="small"
        :row-key="(r: RuntimeRow) => String(r.ts) + r.msg"
        :max-height="620"
      />

      <n-space v-else vertical :size="8">
        <div
          v-for="(r, i) in rows"
          :key="i"
          style="border-left: 2px solid #2a2f3a; padding-left: 8px"
        >
          <div class="row" style="justify-content: space-between">
            <span class="mono dim" style="font-size: 11px">{{ fmtTime(r.ts) }}</span>
            <n-tag size="tiny" :bordered="false" :type="levelOf(r.level).type">
              {{ levelOf(r.level).text }}
            </n-tag>
          </div>
          <div class="mono" style="font-size: 11px; margin-top: 2px; word-break: break-all">{{ r.msg }}</div>
        </div>
      </n-space>
    </n-card>
  </div>
</template>
