<script setup lang="ts">
import { tSrc } from "../../i18n/index.ts";
import { NAlert, NButton, NGi, NGrid, NInput, NInputNumber, NSelect, NSpace, NTag } from "naive-ui";
import { computed } from "vue";
import { optionsOf } from "@/labels";
import { SELECT_OPTIONS } from "@/composables/useSettings";

/**
 * 常用 · 模型与实锤。
 * 生图模型只能从允许清单里选 —— 因为 /models 目录里没有 image 模型，
 * codex 客户端是编译期常量 gpt-image-2，随便传一个 id 给上游只会 404。
 */
const props = defineProps<{
  hot: Record<string, any>;
  onTouch: (k: string) => void;
  testingImage?: boolean;
  /** 异步任务已经跑了几秒（生图慢，得让人知道还在动） */
  testSeconds?: number;
  imageTest?: { ok: boolean; model: string; accountId: number | null; status: number; latencyMs: number; bytes: number; format: string | null; message: string } | null;
  onTestImage?: () => void;
}>();

const imageOptions = computed(() => {
  const list: string[] = Array.isArray(props.hot.imageModels) ? props.hot.imageModels : [];
  return list.map((m) => ({ label: m, value: m }));
});
</script>

<template>
  <n-grid :cols="1" :x-gap="12" :y-gap="12" item-responsive>
    <n-gi>
      <div class="field-label">{{ tSrc('生图模型（codex 客户端内置的就是 gpt-image-2）') }}</div>
      <div class="row">
        <n-select
          v-model:value="hot.imageModel"
          :options="imageOptions"
          size="small"
          tag
          filterable
          style="min-width: 200px; flex: 1"
          @update:value="onTouch('imageModel')"
        />
        <n-button size="tiny" :loading="testingImage" @click="onTestImage?.()">
          {{ testingImage ? tSrc("生成中 ") + (testSeconds ?? 0) + "s" : tSrc("测试生图") }}
        </n-button>
      </div>
      <div class="row" style="margin-top: 6px; gap: 4px">
        <span class="dim" style="font-size: 11px">{{ tSrc('允许转发：') }}</span>
        <n-tag v-for="m in hot.imageModels ?? []" :key="m" size="tiny" :bordered="false" type="info">{{ m }}</n-tag>
      </div>
      <div class="dim" style="font-size: 11px; margin-top: 4px">
        自检走后台任务轮询（生图几十秒，同步等会被 CDN 超时切断），最多等 3 分钟。<br />
        生图模型属于 <code>image_gen</code> {{ tSrc('独立命名空间，') }}<b>{{ tSrc('不在') }} <code>/models</code> {{ tSrc('里') }}</b>；不在这份清单里的 model 会被网关直接 404，
        不会傻乎乎转发给上游。改清单请编辑 config.yaml 的 <code>imageModels</code>。
      </div>

      <n-alert v-if="imageTest" :type="imageTest.ok ? 'success' : 'error'" :bordered="false" style="margin-top: 8px">
        <div class="row" style="gap: 6px; margin-bottom: 4px">
          <n-tag size="tiny" :bordered="false" :type="imageTest.ok ? 'success' : 'error'">{{ imageTest.ok ? tSrc("通过") : tSrc("未通过") }}</n-tag>
          <n-tag size="tiny" :bordered="false">{{ imageTest.model }}</n-tag>
          <n-tag v-if="imageTest.accountId" size="tiny" :bordered="false">账号 #{{ imageTest.accountId }}</n-tag>
          <n-tag v-if="imageTest.status" size="tiny" :bordered="false">HTTP {{ imageTest.status }}</n-tag>
          <n-tag v-if="imageTest.latencyMs" size="tiny" :bordered="false">{{ imageTest.latencyMs }} ms</n-tag>
          <n-tag v-if="imageTest.format" size="tiny" :bordered="false">{{ imageTest.format }} · {{ Math.round(imageTest.bytes / 1024) }} KB</n-tag>
        </div>
        {{ imageTest.message }}
      </n-alert>
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('模型校验（请求的模型必须在账号的模型列表里）') }}</div>
      <n-select v-model:value="hot.modelValidation" :options="optionsOf('modelValidation', SELECT_OPTIONS.modelValidation)" size="small" @update:value="onTouch('modelValidation')" />
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('模型实锤（上游自报模型与请求不一致时）') }}</div>
      <n-select v-model:value="hot.modelAuditMode" :options="optionsOf('modelAuditMode', SELECT_OPTIONS.modelAuditMode)" size="small" @update:value="onTouch('modelAuditMode')" />
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('上下文守卫（请求超过上下文窗口时）') }}</div>
      <div class="row">
        <n-select v-model:value="hot.contextGuard" :options="optionsOf('contextGuard', SELECT_OPTIONS.contextGuard)" size="small" style="width: 160px" @update:value="onTouch('contextGuard')" />
        <n-input-number :value="hot.contextHeadroom" :min="0" :max="1" :step="0.05" size="small" style="width: 120px" @update:value="(v: number | null) => { hot.contextHeadroom = v; onTouch('contextHeadroom'); }" />
        <span class="dim" style="font-size: 11px">{{ tSrc('余量 0~1（留给输出）') }}</span>
      </div>
    </n-gi>

    <n-gi>
      <div class="field-label">{{ tSrc('禁用模型（逗号分隔，不出现在 /v1/models 里）') }}</div>
      <n-input
        :value="Array.isArray(hot.modelDisabled) ? hot.modelDisabled.join(',') : String(hot.modelDisabled ?? '')"
        size="small"
        :placeholder="tSrc('留空表示全部可用')"
        @update:value="(v: string) => { hot.modelDisabled = v.split(',').map((s) => s.trim()).filter(Boolean); onTouch('modelDisabled'); }"
      />
    </n-gi>
  </n-grid>
</template>
