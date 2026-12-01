<script setup lang="ts">
import { tSrc } from "../../i18n/index.ts";
import { NAlert, NButton, NDescriptions, NDescriptionsItem, NModal, NSelect, NSpace, NTag } from "naive-ui";
import { computed } from "vue";
import { fmtTime, type AccountRow, type ProbeRow } from "@/api";
import ModelTestList from "@/components/accounts/ModelTestList.vue";
import { useProbe } from "@/composables/useProbe";
import { useIsMobile } from "@/useMedia";

/**
 * 模型与探活弹窗。
 * - 模型清单由该账号实时拉取，不再有全局默认模型
 * - 探活走流式（上游 /responses 强制 stream:true），顺带核对上游自报模型
 */
const props = defineProps<{ reload: () => Promise<void> | void }>();

const isMobile = useIsMobile();
const {
  open, account, models, selected, result, fetchedAt, source, tookMs,
  keyword, expanded, elapsed, loadingModels, anyProbing,
  visible, hiddenCount, isProbing, openFor, loadModels, test, close
} = useProbe(props.reload);

const selectOptions = computed(() =>
  models.value.map((m) => ({
    label: m.slug + (m.contextWindow ? tSrc("  ·  上下文 ") + m.contextWindow.toLocaleString("en-US") : ""),
    value: m.slug
  }))
);

const servedMatches = computed(() => !!result.value?.servedModel && result.value.servedModel === result.value.model);

function openForAccount(row: AccountRow, last?: ProbeRow): void {
  void openFor(row, last);
}

defineExpose({ openForAccount });
</script>

<template>
  <n-modal
    :show="open"
    preset="card"
    :title="tSrc('模型与探活 · 账号 #') + (account?.id ?? '')"
    :style="{ maxWidth: '720px', width: '94vw' }"
    @update:show="(v: boolean) => { if (!v) close(); }"
  >
    <n-space vertical :size="12">
      <n-alert type="info" :bordered="false">{{ tSrc("模型来自这个账号实时拉取的") }}<code>/models</code>{{ tSrc("（不同套餐可见模型不同），网关没有\"默认模型\"； 探活请求强制") }}<code>stream: true</code>{{ tSrc("，并核对上游自报模型是否与请求一致。 生图模型（如") }}<code>gpt-image-1</code>{{ tSrc("）不在这个列表里，它在「设置 → 生图模型」里单独配置。") }}</n-alert>

      <div class="row">
        <n-select
          v-model:value="selected"
          :options="selectOptions"
          :loading="loadingModels"
          filterable
          :placeholder="tSrc('该账号暂无可选模型，点右侧刷新')"
          style="min-width: 220px; flex: 1"
        />
        <n-button :loading="loadingModels" @click="loadModels(true)">
          {{ loadingModels ? tSrc("拉取中 ") + elapsed.toFixed(1) + "s" : tSrc("刷新模型") }}
        </n-button>
        <n-button type="primary" :loading="anyProbing" :disabled="!selected" @click="test()">{{ tSrc("开始测试") }}</n-button>
      </div>

      <div v-if="fetchedAt" class="dim" style="font-size: 12px">{{ tSrc("模型列表更新于") }}{{ fmtTime(fetchedAt) }}{{ tSrc("· 来源") }}{{ source === "account" ? tSrc("该账号") : tSrc("号池并集") }}
        <template v-if="tookMs">{{ tSrc("· 本次拉取") }}{{ (tookMs / 1000).toFixed(1) }}{{ tSrc("秒") }}</template>
      </div>

      <Transition name="slide-up">
        <div v-if="result">
          <n-alert :type="result.ok ? (result.degraded ? 'warning' : 'success') : 'error'" :bordered="false">
            <b>{{ result.ok ? (result.degraded ? tSrc("通过（响应偏慢）") : tSrc("通过")) : tSrc("未通过") }}</b> · {{ result.model }}
          </n-alert>
          <n-descriptions :column="isMobile ? 1 : 2" size="small" bordered label-placement="left" style="margin-top: 10px">
            <n-descriptions-item :label="tSrc('总耗时')">{{ result.latencyMs }}{{ tSrc("毫秒") }}</n-descriptions-item>
            <n-descriptions-item :label="tSrc('首字耗时')">
              {{ result.ttftMs !== undefined ? result.ttftMs + tSrc(" 毫秒") : "—" }}
            </n-descriptions-item>
            <n-descriptions-item :label="tSrc('HTTP 状态')">{{ result.status || "—" }}</n-descriptions-item>
            <n-descriptions-item :label="tSrc('上游自报模型')">
              <span v-if="result.servedModel">
                {{ result.servedModel }}
                <n-tag
                  size="tiny" :bordered="false" style="margin-left: 4px"
                  :type="servedMatches ? 'success' : 'warning'"
                >{{ servedMatches ? tSrc("与请求一致") : tSrc("与请求不一致") }}</n-tag>
              </span>
              <span v-else class="dim">{{ tSrc('未上报') }}</span>
            </n-descriptions-item>
            <n-descriptions-item :label="tSrc('测试题')">{{ result.challenge }}</n-descriptions-item>
            <n-descriptions-item :label="tSrc('期望答案')">{{ result.expected || "—" }}</n-descriptions-item>
            <n-descriptions-item :label="tSrc('模型回答')">{{ result.got || "—" }}</n-descriptions-item>
            <n-descriptions-item :label="tSrc('说明')">{{ result.message }}</n-descriptions-item>
            <n-descriptions-item :label="tSrc('测试时间')">{{ fmtTime(result.at) }}</n-descriptions-item>
          </n-descriptions>
        </div>
      </Transition>

      <ModelTestList
          v-model:keyword="keyword"
          :models="models"
          :visible="visible"
          :expanded="expanded"
          :hidden-count="hiddenCount"
          :result="result"
          :is-probing="isProbing"
          :busy="anyProbing"
        @toggle-expand="expanded = !expanded"
        @test="test($event)"
      />
    </n-space>

    <template #footer>
      <div style="display: flex; justify-content: flex-end">
        <n-button size="small" @click="close()">{{ tSrc('关闭') }}</n-button>
      </div>
    </template>
  </n-modal>
</template>
