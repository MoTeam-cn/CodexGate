<script setup lang="ts">
import { tSrc } from "../../i18n/index.ts";
import { NAlert, NGi, NGrid, NInput, NInputNumber, NSelect, NSwitch } from "naive-ui";
import { optionsOf } from "@/labels";
import { SELECT_OPTIONS } from "@/composables/useSettings";

/**
 * 高级设置：给我们这种人准备的，普通用户根本不用碰。
 * 每一项都显式标注影响面，默认折叠在「高级」里。
 */
defineProps<{ hot: Record<string, any>; onTouch: (k: string) => void }>();
</script>

<template>
  <n-alert type="warning" :bordered="false" style="margin-bottom: 10px">{{ tSrc("这里的项会影响\"像不像 Codex 客户端\"。除非你清楚副作用，否则保持默认（strict / canonical / session）。") }}</n-alert>

  <n-grid :cols="1" :x-gap="12" :y-gap="10" item-responsive>
    <n-gi>
      <div class="field-label">{{ tSrc('上游接口地址（换到自建镜像时才改）') }}</div>
      <n-input v-model:value="hot.upstreamBase" size="small" @update:value="onTouch('upstreamBase')" />
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('身份守卫 · 缺 Codex 指纹头的请求') }}</div>
      <n-select v-model:value="hot.guardMode" :options="optionsOf('guardMode', SELECT_OPTIONS.guardMode)" size="small" @update:value="onTouch('guardMode')" />
      <div class="dim" style="font-size: 11px; margin-top: 4px">{{ tSrc('strict 会直接 400；宽松则尽量补头。') }}</div>
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('请求头模式') }}</div>
      <n-select v-model:value="hot.headerMode" :options="optionsOf('headerMode', SELECT_OPTIONS.headerMode)" size="small" @update:value="onTouch('headerMode')" />
      <div class="dim" style="font-size: 11px; margin-top: 4px">{{ tSrc('规范 = 只放行白名单头；兼容 = 额外保留 x-* 头。') }}</div>
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('请求体归一') }}</div>
      <n-select v-model:value="hot.bodyNormalize" :options="optionsOf('bodyNormalize', SELECT_OPTIONS.bodyNormalize)" size="small" @update:value="onTouch('bodyNormalize')" />
      <div class="dim" style="font-size: 11px; margin-top: 4px">{{ tSrc('强制 store=false / tool_choice=auto，并补 include。') }}</div>
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('指纹收敛') }}</div>
      <n-select v-model:value="hot.fingerprintMode" :options="optionsOf('fingerprintMode', SELECT_OPTIONS.fingerprintMode)" size="small" @update:value="onTouch('fingerprintMode')" />
      <div class="dim" style="font-size: 11px; margin-top: 4px">{{ tSrc('会话级 = 同一会话内指纹字段固定，换会话再变。') }}</div>
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('思考链冲突时的换号策略') }}</div>
      <n-select v-model:value="hot.reasoningConflict" :options="optionsOf('reasoningConflict', SELECT_OPTIONS.reasoningConflict)" size="small" @update:value="onTouch('reasoningConflict')" />
      <div class="dim" style="font-size: 11px; margin-top: 4px">{{ tSrc('严格 = 绑定号不可用就 409，绝不悄悄换号。') }}</div>
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('遥测归因体检') }}</div>
      <n-select v-model:value="hot.telemetryInspect" :options="optionsOf('telemetryInspect', SELECT_OPTIONS.telemetryInspect)" size="small" @update:value="onTouch('telemetryInspect')" />
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('缺失请求头自动补齐') }}</div>
      <n-switch v-model:value="hot.injectMissing" size="small" @update:value="onTouch('injectMissing')" />
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('会话粘性有效期（秒）') }}</div>
      <n-input-number :value="hot.sessionStickyTtlSec" :min="60" :step="300" size="small" style="width: 100%" @update:value="(v: number | null) => { hot.sessionStickyTtlSec = v; onTouch('sessionStickyTtlSec'); }" />
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('掺水告警阈值（%）') }}</div>
      <n-input-number :value="hot.modelAuditAlertPct" :min="0" :max="100" size="small" style="width: 100%" @update:value="(v: number | null) => { hot.modelAuditAlertPct = v; onTouch('modelAuditAlertPct'); }" />
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('出口自检模式') }}</div>
      <n-select v-model:value="hot.ipCheckMode" :options="optionsOf('ipCheckMode', SELECT_OPTIONS.ipCheckMode)" size="small" @update:value="onTouch('ipCheckMode')" />
      <div class="dim" style="font-size: 11px; margin-top: 4px">{{ tSrc('block = 出口不可用时 /v1 直接 503。') }}</div>
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('告警地区（逗号分隔，只告警不阻断）') }}</div>
      <n-input
        :value="Array.isArray(hot.egressBlockLoc) ? hot.egressBlockLoc.join(',') : String(hot.egressBlockLoc ?? '')"
        size="small"
        placeholder="CN,IR,KP"
        @update:value="(v: string) => { hot.egressBlockLoc = v.split(',').map((s) => s.trim()).filter(Boolean); onTouch('egressBlockLoc'); }"
      />
    </n-gi>
  </n-grid>
</template>
