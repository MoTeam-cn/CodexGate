<script setup lang="ts">
import { tSrc } from "../../i18n/index.ts";
import { NAlert, NButton, NInput, NInputNumber, NSpace, NSwitch, NTag } from "naive-ui";
import type { NetTestResult } from "@/api";

/**
 * 常用 · 网络与出口。
 * 只放日常会调的：代理、超时、探活。上游基址/自检模式/告警地区都在「高级」里。
 */
const props = defineProps<{
  hot: Record<string, any>;
  busy: { is: (k: string) => boolean };
  testResult: NetTestResult | null;
  onTouch: (k: string) => void;
  onTest: () => void;
  onEgress: () => void;
}>();

function num(key: string, v: number | null): void {
  props.hot[key] = v;
  props.onTouch(key);
}
</script>

<template>
  <n-space vertical :size="14">
    <div>
      <div class="field-label">{{ tSrc('出站代理') }}</div>
      <div class="row">
        <n-input
          v-model:value="hot.upstreamProxy"
          size="small"
          :placeholder="tSrc('留空 = 直连；http://127.0.0.1:10808 或 socks5h://127.0.0.1:10808')"
          style="flex: 1; min-width: 220px"
          @update:value="onTouch('upstreamProxy')"
        />
        <n-button size="small" :loading="busy.is('net.test')" @click="onTest()">{{ tSrc('测试连通性') }}</n-button>
        <n-button size="small" :loading="busy.is('net.egress')" @click="onEgress()">{{ tSrc('出口自检') }}</n-button>
      </div>
      <div class="dim" style="font-size: 11px; margin-top: 4px">
        支持 http / https / socks5 / socks5h；socks5 也会把域名交给代理解析，避免按 IP 分流偷偷直连。
      </div>
    </div>

    <Transition name="slide-up">
      <n-alert v-if="testResult" :type="testResult.ok ? 'success' : 'warning'" :bordered="false">
        <div class="row" style="margin-bottom: 4px">
          <n-tag size="tiny" :bordered="false" :type="testResult.ok ? 'success' : 'error'">{{ testResult.ok ? tSrc("连通") : tSrc("不通") }}</n-tag>
          <n-tag v-if="testResult.proxied" size="tiny" :bordered="false" type="info">{{ tSrc('走代理') }}</n-tag>
          <n-tag v-if="testResult.direct" size="tiny" :bordered="false">{{ tSrc('直连对照') }}</n-tag>
        </div>
        {{ testResult.verdict }}
      </n-alert>
    </Transition>

    <div class="row" style="gap: 16px; align-items: flex-end; flex-wrap: wrap">
      <div style="width: 160px">
        <div class="field-label">{{ tSrc('上游超时（毫秒）') }}</div>
        <n-input-number :value="hot.upstreamTimeoutMs" :min="1000" :step="1000" size="small" style="width: 100%" @update:value="(v: number | null) => num('upstreamTimeoutMs', v)" />
      </div>
      <div>
        <div class="field-label">{{ tSrc('主动探活') }}</div>
        <div class="row">
          <n-switch v-model:value="hot.probeEnabled" size="small" @update:value="onTouch('probeEnabled')" />
          <n-input-number :value="hot.probeIntervalSec" :min="60" :step="60" size="small" style="width: 110px" @update:value="(v: number | null) => num('probeIntervalSec', v)" />
          <span class="dim" style="font-size: 11px">{{ tSrc('秒 · 用账号自己的首选模型') }}</span>
        </div>
      </div>
    </div>
  </n-space>
</template>
