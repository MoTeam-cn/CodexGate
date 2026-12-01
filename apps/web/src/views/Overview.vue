<script setup lang="ts">
import { tSrc } from "../i18n/index.ts";
import { computed, onMounted, ref } from "vue";
import {
  NAlert, NButton, NCard, NGi, NGrid, NSkeleton, NSpace, NStatistic, NTag, NTooltip
} from "naive-ui";
import { useBusy } from "@/busy";
import { call, fmtTime, type OverviewData } from "@/api";
import { auditOf } from "@/labels";
import { useIsMobile } from "@/useMedia";
import { errText, toast } from "@/ui";
import { formatObj } from "@/util";
import TipCard from "@/components/ui/TipCard.vue";

const isMobile = useIsMobile();
const data = ref<OverviewData | null>(null);
const egress = ref<any>(null);
const loading = ref(true);
const busy = useBusy();

const health = computed(() => {
  const a = data.value?.accounts;
  if (!a) return null;
  if (a.total === 0) return { type: "warning" as const, text: tSrc("号池是空的：去「号池」页登录一个账号，网关才有上游可用。") };
  if (a.active === 0) return { type: "error" as const, text: tSrc("没有可用账号：全部处于 exhausted / error 状态，检查额度或错误信息。") };
  if (a.exhausted + a.error > 0) return { type: "warning" as const, text: tSrc("部分账号不可用（exhausted/error），请求会自动避开它们。") };
  return { type: "success" as const, text: tSrc("号池健康。") };
});

async function load() {
  try {
    data.value = await call<OverviewData>("overview");
    const s = await call<{ stored: Record<string, string> }>("settings");
    if (s.stored?.egressReport) {
      try { egress.value = JSON.parse(s.stored.egressReport); } catch { egress.value = null; }
    }
  } catch (e) {
    toast.error(errText(e));
  } finally {
    loading.value = false;
  }
}

async function testEgress() {
  busy.set("overview.reload", true);
  try {
    const r = await call<any>("settings.set", { key: "egress" });
    egress.value = r;
    if (r.warnings?.length) toast.warn(tSrc("出口有 ") + r.warnings.length + tSrc(" 条告警"));
    else toast.success(tSrc("出口正常"));
  } catch (e) {
    toast.error(errText(e));
  } finally {
    busy.set("overview.reload", false);
  }
}

onMounted(load);
</script>

<template>
  <div class="page">
    <div v-if="loading" class="grid">
      <n-skeleton v-for="i in 4" :key="i" height="92px" :sharp="false" />
    </div>

    <template v-else-if="data">
      <n-alert v-if="health" :type="health.type" :bordered="false">{{ health.text }}</n-alert>

      <n-grid :cols="1" :x-gap="12" :y-gap="12" responsive="screen" item-responsive>
        <n-gi span="1 s:1 m:1 l:1">
          <n-card size="small" hoverable>
            <n-statistic :label="tSrc('账号')" :value="data.accounts.total">
              <template #suffix><span class="dim" style="font-size: 12px">/ {{ data.accounts.active }}{{ tSrc("可用") }}</span></template>
            </n-statistic>
            <div class="row" style="margin-top: 8px">
              <n-tag size="small" :bordered="false" type="success">{{ data.accounts.active }}{{ tSrc("可用") }}</n-tag>
              <n-tag size="small" :bordered="false" type="warning">{{ data.accounts.exhausted }}{{ tSrc("额度用尽") }}</n-tag>
              <n-tag size="small" :bordered="false" type="error">{{ data.accounts.error }}{{ tSrc("异常") }}</n-tag>
            </div>
          </n-card>
        </n-gi>
        <n-gi>
          <n-card size="small" hoverable>
            <n-statistic label="API Key" :value="data.keys" />
            <div class="dim" style="margin-top: 8px; font-size: 12px">{{ tSrc("会话绑定") }}{{ data.sticky }}{{ tSrc("条") }}</div>
          </n-card>
        </n-gi>
        <n-gi>
          <n-card size="small" hoverable>
            <n-statistic :label="tSrc('24h 请求')" :value="data.tokens.requests" />
            <div class="row" style="margin-top: 8px">
              <n-tooltip placement="top">
                <template #trigger><n-tag size="tiny" :bordered="false">{{ tSrc("输入") }}{{ formatObj(data.tokens.input) }}</n-tag></template>
                <TipCard
                  :title="tSrc('输入 token（近 24 小时）')"
                  :rows="[{ label: tSrc('合计'), value: String(data.tokens.input), strong: true }]"
                  :note="tSrc('包含命中提示缓存的部分')"
                />
              </n-tooltip>
              <n-tooltip placement="top">
                <template #trigger><n-tag size="tiny" :bordered="false">{{ tSrc("输出") }}{{ formatObj(data.tokens.output) }}</n-tag></template>
                <TipCard
                  :title="tSrc('输出 token（近 24 小时）')"
                  :rows="[{ label: tSrc('合计'), value: String(data.tokens.output), strong: true }]"
                />
              </n-tooltip>
              <n-tooltip placement="top">
                <template #trigger><n-tag size="tiny" :bordered="false">{{ tSrc("缓存") }}{{ formatObj(data.tokens.cached) }}</n-tag></template>
                <TipCard
                  :title="tSrc('缓存命中 token')"
                  :rows="[{ label: tSrc('命中'), value: String(data.tokens.cached), strong: true }]"
                  :note="tSrc('这部分通常按折扣计价')"
                />
              </n-tooltip>
            </div>
          </n-card>
        </n-gi>
        <n-gi>
          <n-card size="small" hoverable>
            <n-statistic :label="tSrc('模型目录')" :value="data.models.count">
              <template #suffix>
                <n-tag v-if="data.models.stale" size="small" type="warning" :bordered="false">{{ tSrc('过期') }}</n-tag>
              </template>
            </n-statistic>
            <n-tooltip placement="top" style="max-width: 300px">
              <template #trigger>
                <div class="dim" style="margin-top: 8px; font-size: 12px">
                  {{ data.models.fetchedAt ? fmtTime(data.models.fetchedAt) : tSrc("尚未拉取") }}
                </div>
              </template>{{ tSrc("模型目录按账号实时拉取后取并集：请求没写 model 时用并集里第一个，探活在账号自己的列表里选。 这里的数量就是") }}<code>/v1/models</code>{{ tSrc("会返回的模型数。") }}</n-tooltip>
          </n-card>
        </n-gi>
      </n-grid>

      <n-card size="small" :title="tSrc('模型实锤（近 24h）')">
        <n-space v-if="data.audit.length">
          <n-tag
            v-for="a in data.audit"
            :key="a.audit"
            :type="a.audit === 'mismatch' ? 'error' : a.audit === 'variant' ? 'warning' : a.audit === 'match' ? 'success' : 'default'"
            :bordered="false"
          >
            {{ auditOf(a.audit).text }} · {{ a.count }}
          </n-tag>
        </n-space>
        <n-alert v-else type="info" :bordered="false">{{ tSrc("还没有请求记录。发一次请求后这里会出现\"响应自报模型 vs 实发模型\"的判定。") }}</n-alert>
        <div class="dim" style="margin-top: 10px; font-size: 12px">{{ tSrc("「疑似掺水」= 上游自报的模型与实际请求的不是同族；「同族别名」= 只差 -latest 或日期后缀，不算问题。") }}</div>
      </n-card>

      <n-card size="small" :title="tSrc('出口自检（Cloudflare /cdn-cgi/trace）')">
        <template #header-extra>
          <n-button size="tiny" :loading="busy.is('overview.reload')" @click="testEgress">{{ tSrc('重测') }}</n-button>
        </template>
        <template v-if="egress">
          <n-space v-if="egress.warnings?.length" vertical>
            <n-alert v-for="(w, i) in egress.warnings" :key="i" type="warning" :bordered="false">{{ w }}</n-alert>
          </n-space>
          <n-alert v-else type="success" :bordered="false">{{ egress.message }}</n-alert>
          <n-space style="margin-top: 10px">
            <n-tag v-if="egress.proxied" size="small" :bordered="false">{{ tSrc("出口") }}{{ egress.proxied.ip }} · {{ egress.proxied.loc }}/{{ egress.proxied.colo }} · {{ egress.proxied.tls }}
            </n-tag>
            <n-tag v-if="egress.direct" size="small" :bordered="false">{{ tSrc("直连") }}{{ egress.direct.ip }} · {{ egress.direct.loc }}
            </n-tag>
          </n-space>
        </template>
        <n-alert v-else type="info" :bordered="false">{{ tSrc("还没测过。启动时") }}<code>IP_CHECK=off</code>{{ tSrc("会跳过自检，点右上角「重测」或去设置页跑一次。") }}</n-alert>
      </n-card>
    </template>
  </div>
</template>
