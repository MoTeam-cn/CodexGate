<script setup lang="ts">
import { tSrc } from "../../i18n/index.ts";
import { NGi, NGrid, NInputNumber, NSelect, NSwitch } from "naive-ui";
import { optionsOf } from "@/labels";
import { SELECT_OPTIONS } from "@/composables/useSettings";

/** 请求规范与指纹：身份守卫、头集合、体归一、指纹收敛、换号策略 */
const props = defineProps<{ hot: Record<string, any>; onTouch: (k: string) => void }>();
</script>

<template>
  <n-grid :cols="1" :x-gap="12" :y-gap="10" item-responsive>
    <n-gi>
      <div class="field-label">{{ tSrc('身份守卫（缺 Codex 指纹头的请求怎么处理）') }}</div>
      <n-select v-model:value="hot.guardMode" :options="optionsOf('guardMode', SELECT_OPTIONS.guardMode)" size="small" @update:value="onTouch('guardMode')" />
    </n-gi>
    <n-gi>
      <div class="field-label">{{ tSrc('请求头模式') }}</div>
      <n-select v-model:value="hot.headerMode" :options="optionsOf('headerMode', SELECT_OPTIONS.headerMode)" size="small" @update:value="onTouch('headerMode')" />
    </n-gi>
    <n-gi>
      <div class="field-label">{{ tSrc('请求体归一（store / tool_choice / include）') }}</div>
      <n-select v-model:value="hot.bodyNormalize" :options="optionsOf('bodyNormalize', SELECT_OPTIONS.bodyNormalize)" size="small" @update:value="onTouch('bodyNormalize')" />
    </n-gi>
    <n-gi>
      <div class="field-label">{{ tSrc('指纹收敛（会话内字段是否固定）') }}</div>
      <n-select v-model:value="hot.fingerprintMode" :options="optionsOf('fingerprintMode', SELECT_OPTIONS.fingerprintMode)" size="small" @update:value="onTouch('fingerprintMode')" />
    </n-gi>
    <n-gi>
      <div class="field-label">{{ tSrc('思考链冲突时的换号策略') }}</div>
      <n-select v-model:value="hot.reasoningConflict" :options="optionsOf('reasoningConflict', SELECT_OPTIONS.reasoningConflict)" size="small" @update:value="onTouch('reasoningConflict')" />
    </n-gi>
    <n-gi>
      <div class="field-label">{{ tSrc('遥测归因体检（上游自报客户端信号）') }}</div>
      <n-select v-model:value="hot.telemetryInspect" :options="optionsOf('telemetryInspect', SELECT_OPTIONS.telemetryInspect)" size="small" @update:value="onTouch('telemetryInspect')" />
    </n-gi>
    <n-gi>
      <div class="field-label">{{ tSrc('缺失请求头自动补齐') }}</div>
      <n-switch v-model:value="hot.injectMissing" size="small" @update:value="onTouch('injectMissing')" />
    </n-gi>
    <n-gi>
      <div class="field-label">{{ tSrc('会话粘性有效期（秒）') }}</div>
      <n-input-number
        :value="hot.sessionStickyTtlSec"
        :min="60"
        :step="300"
        size="small"
        style="width: 100%"
        @update:value="(v: number | null) => { hot.sessionStickyTtlSec = v; onTouch('sessionStickyTtlSec'); }"
      />
    </n-gi>
  </n-grid>
</template>
