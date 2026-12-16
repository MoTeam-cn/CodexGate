<script setup lang="ts">
import { tSrc } from "@/i18n/index.ts";
import { tableScrollX } from "@/table.ts";
import { h, onMounted, ref } from "vue";
import {
  NAlert, NButton, NCard, NDataTable, NEmpty, NGi, NGrid, NInput, NSelect, NSpace, NSpin,
  NTag, type DataTableColumns
} from "naive-ui";
import { oneLine, tip, tipPanel } from "@/components/ui/tooltip.ts";
import { auditOf } from "@/labels";
import AuditTag from "@/components/AuditTag.vue";
import { callQuery, fmtTime, type LogRow } from "@/api";
import { outcomeOf, protocolOf } from "@/labels";
import { fmtDuration, fmtServiceTier, fmtSpeed } from "@/format.ts";
import { useIsMobile } from "@/useMedia";
import { errText, toast } from "@/ui";

const isMobile = useIsMobile();
const rows = ref<LogRow[]>([]);
const loading = ref(true);
const audit = ref<string | null>(null);
const sessionId = ref("");
const limit = ref("100");

const auditOptions = [
  { label: tSrc("全部"), value: "" },
  { label: tSrc("一致"), value: "match" },
  { label: tSrc("同族别名"), value: "variant" },
  { label: tSrc("不同族（疑似掺水）"), value: "mismatch" },
  { label: tSrc("未知"), value: "unknown" }
];
const limitOptions = ["50", "100", "200", "500"].map((v) => ({ label: v + tSrc(" 条"), value: v }));

async function load() {
  loading.value = true;
  try {
    const d = await callQuery<{ logs: LogRow[] }>("logs", {
      limit: limit.value, audit: audit.value || undefined, sessionId: sessionId.value.trim() || undefined
    });
    rows.value = d.logs ?? [];
  } catch (e) {
    toast.error(errText(e));
  } finally {
    loading.value = false;
  }
}

const columns: DataTableColumns<LogRow> = [
  { title: tSrc("时间"), key: "ts", width: 156, fixed: "left", render: (r) => h("span", { class: "mono" }, fmtTime(r.ts)) },
  { title: tSrc("接口"), key: "protocol", width: 96, render: (r) => protocolOf(r.protocol) },
  {
    title: tSrc("模型链"), key: "model", minWidth: 200,
    render: (r) => {
      const line = oneLine(
        h("span", { class: "mono" }, r.model || "—"),
        r.sentModel && r.sentModel !== r.model
          ? h(NTag, { size: "tiny", bordered: false, style: "opacity:.85" }, { default: () => tSrc("下发 ") + r.sentModel })
          : null,
        r.responseModel && r.responseModel !== r.sentModel
          ? h(NTag, {
              size: "tiny", bordered: false,
              type: r.modelAudit === "mismatch" ? "error" : "default"
            }, { default: () => tSrc("自报 ") + r.responseModel })
          : null
      );
      return tip(() => line, () =>
        tipPanel({
          title: tSrc("模型链路"),
          tags: [{ text: auditOf(r.modelAudit).text, type: r.modelAudit === "mismatch" ? "error" : r.modelAudit === "variant" ? "warning" : "success" }],
          rows: [
            { label: tSrc("请求"), value: r.model || "—", strong: true },
            { label: tSrc("下发"), value: r.sentModel || "—", dim: true },
            { label: tSrc("自报"), value: r.responseModel || "—", strong: r.modelAudit === "mismatch" }
          ]
        })
      );
    }
  },
  { title: tSrc("实锤"), key: "modelAudit", width: 132, render: (r) => h(AuditTag, { verdict: r.modelAudit, engineOk: r.engineOk }) },
  { title: tSrc("服务档位"), key: "serviceTier", width: 120, render: (r) => fmtServiceTier(r.serviceTier) },
  { title: tSrc("思考强度"), key: "reasoningEffort", width: 96, render: (r) => r.reasoningEffort || "-" },
  { title: tSrc("账号"), key: "accountId", width: 68, render: (r) => (r.accountId ?? "-") },
  { title: tSrc("状态"), key: "status", width: 72, render: (r) => h(NTag, { size: "small", bordered: false, type: r.status === 200 ? "success" : "warning" }, { default: () => String(r.status) }) },
  { title: tSrc("结果"), key: "outcome", width: 112, render: (r) => outcomeOf(r.outcome) },
  {
    title: tSrc("耗时"), key: "latencyMs", width: 88,
    render: (r) => tip(
      () => h("span", { class: "mono", style: "white-space:nowrap" }, fmtDuration(r.latencyMs)),
      () =>
        tipPanel({
          title: tSrc("耗时拆解"),
          rows: [
            { label: tSrc("总耗时"), value: fmtDuration(r.latencyMs), strong: true },
            { label: tSrc("首字"), value: fmtDuration(r.ttftMs), strong: false },
            {
              label: tSrc("生成阶段"),
              value: fmtDuration(r.ttftMs ? r.latencyMs - r.ttftMs : null),
              dim: true
            },
            { label: tSrc("出字速度"), value: fmtSpeed(r.outputTokens, r.latencyMs, r.ttftMs), dim: true }
          ]
        })
    )
  },
  { title: tSrc("首字"), key: "ttftMs", width: 84, render: (r) => h("span", { class: "mono", style: "white-space:nowrap" + (r.ttftMs ? "" : ";opacity:.5") }, fmtDuration(r.ttftMs)) },
  { title: tSrc("速度"), key: "speed", width: 92, render: (r) => h("span", { class: "mono", style: "white-space:nowrap" }, fmtSpeed(r.outputTokens, r.latencyMs, r.ttftMs)) },
  {
    title: tSrc("输入/缓存/输出"), key: "tokens", width: 142,
    render: (r) => tip(
      () => h("span", { class: "mono", style: "white-space:nowrap" }, r.inputTokens + " / " + r.cachedInputTokens + " / " + r.outputTokens),
      () =>
        tipPanel({
          title: tSrc("token 用量"),
          rows: [
            { label: tSrc("输入总量"), value: String(r.inputTokens), strong: true },
            { label: tSrc("其中缓存命中"), value: String(r.cachedInputTokens), dim: true },
            {
              label: tSrc("缓存命中率"),
              value: r.inputTokens > 0 ? Math.round((r.cachedInputTokens / r.inputTokens) * 100) + "%" : "—",
              dim: true
            },
            { label: tSrc("缓存写入"), value: String(r.cacheWriteTokens), dim: true },
            { label: tSrc("输出总量"), value: String(r.outputTokens), strong: true },
            { label: tSrc("其中推理"), value: String(r.reasoningTokens), dim: true },
            { label: tSrc("合计"), value: String(r.totalTokens), strong: true },
            { label: tSrc("口径"), value: tSrc("上游自报；输入已含缓存命中"), dim: true }
          ]
        })
    )
  },
  {
    title: tSrc("会话"), key: "sessionId", width: 112,
    render: (r) => tip(
      () => h("span", { class: "mono" }, (r.sessionId || r.threadId || "—").slice(0, 12)),
      () =>
        tipPanel({
          title: tSrc("会话标识"),
          rows: [
            { label: tSrc("会话"), value: r.sessionId || "—", strong: true },
            { label: tSrc("线程"), value: r.threadId || "—", dim: true }
          ]
        })
    )
  },
  {
    title: tSrc("详情"), key: "detail", minWidth: 140,
    render: (r) => {
      const text = r.detail || "—";
      return tip(() => h("span", { class: "dim mono" }, text.slice(0, 40)), () => text, 420);
    }
  }
];
const scrollX = tableScrollX(columns as any);


onMounted(load);
</script>


<template>
  <div class="page">
    <n-card size="small">
      <n-grid :cols="1" :x-gap="8" :y-gap="8" responsive="screen" item-responsive>
        <n-gi span="1 s:1 m:3">
          <n-select v-model:value="audit" :options="auditOptions" :placeholder="tSrc('实锤筛选')" clearable />
        </n-gi>
        <n-gi span="1 s:1 m:4">
          <n-input v-model:value="sessionId" :placeholder="tSrc('按 session / thread 过滤')" clearable @keyup.enter="load" />
        </n-gi>
        <n-gi span="1 s:1 m:2">
          <n-select v-model:value="limit" :options="limitOptions" />
        </n-gi>
        <n-gi span="1 s:1 m:3">
          <n-button type="primary" block :loading="loading" @click="load">{{ tSrc('刷新') }}</n-button>
        </n-gi>
      </n-grid>
    </n-card>

    <n-card size="small">
      <template #header>{{ tSrc('请求日志') }}</template>
      <template #header-extra><span class="dim" style="font-size: 12px">{{ rows.length }}{{ tSrc("条") }}</span></template>

      <n-spin v-if="loading" style="display: block; margin: 30px auto" />
      <n-empty v-else-if="!rows.length" :description="tSrc('没有匹配的请求（先签个 Key 发一次请求）')" style="padding: 30px 0" />

      <n-data-table
        v-else-if="!isMobile"
          :columns="columns"
          :data="rows"
          :bordered="false"
          size="small"
          :row-key="(r: LogRow) => r.id"
          :max-height="600"
          :scroll-x="scrollX"
        />

      <n-space v-else vertical :size="8">
        <n-card v-for="r in rows" :key="r.id" size="small" embedded>
          <div class="row" style="justify-content: space-between">
            <span class="mono dim" style="font-size: 11px">{{ fmtTime(r.ts) }}</span>
            <span class="row" style="gap: 6px">
              <AuditTag :verdict="r.modelAudit" :engine-ok="r.engineOk" />
              <n-tag size="tiny" :bordered="false" :type="r.status === 200 ? 'success' : 'warning'">{{ r.status }}</n-tag>
            </span>
          </div>
          <div style="margin-top: 4px">{{ r.model }}</div>
          <div v-if="r.responseModel && r.responseModel !== r.sentModel" class="mono" style="font-size: 11px; color: #8b93a7">
            ↳ {{ r.responseModel }}
          </div>
          <div class="dim mono" style="font-size: 11px; margin-top: 4px">{{ tSrc("输入") }}{{ r.inputTokens }}{{ tSrc("/ 缓存") }}{{ r.cachedInputTokens }}{{ tSrc("/ 输出") }}{{ r.outputTokens }} · {{ fmtDuration(r.latencyMs) }}<span v-if="r.ttftMs"> · {{ tSrc("首字") }}{{ fmtDuration(r.ttftMs) }}</span> · {{ fmtSpeed(r.outputTokens, r.latencyMs, r.ttftMs) }}{{ tSrc(" · 账号 #") }}{{ r.accountId ?? "-" }}
            <span v-if="r.serviceTier"> · {{ fmtServiceTier(r.serviceTier) }}</span>
          </div>
          <div v-if="r.detail" class="dim mono" style="font-size: 11px; margin-top: 2px">{{ r.detail.slice(0, 90) }}</div>
        </n-card>
      </n-space>
    </n-card>
  </div>
</template>
