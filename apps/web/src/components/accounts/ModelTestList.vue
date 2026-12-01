<script setup lang="ts">
import { tSrc } from "../../i18n/index.ts";
import { NButton, NEmpty, NInput, NTag, NTooltip } from "naive-ui";
import { computed } from "vue";
import { compactTokens, tokenText } from "@/labels";
import type { ModelInfo, ProbeRow } from "@/api";

/**
 * 模型清单：每行只有一行高。
 * 名字 + 上下文小标签 + 每个思考等级一个小标签，完整信息（含精确 token 数）走 tooltip。
 */
const props = defineProps<{
  models: ModelInfo[];
  visible: ModelInfo[];
  keyword: string;
  expanded: boolean;
  hiddenCount: number;
  result: ProbeRow | null;
  isProbing: (slug: string) => boolean;
  busy: boolean;
}>();

const emit = defineEmits<{
  (e: "update:keyword", v: string): void;
  (e: "toggle-expand"): void;
  (e: "test", slug: string): void;
}>();

const keywordProxy = computed({
  get: () => props.keyword,
  set: (v: string) => emit("update:keyword", v)
});

function lastVerdict(slug: string): "ok" | "bad" | null {
  if (!props.result || props.result.model !== slug) return null;
  return props.result.ok ? "ok" : "bad";
}

/** tooltip 里给完整数值，不让人猜 */
function contextTooltip(m: ModelInfo): string {
  const parts = [tSrc("上下文 ") + tokenText(m.contextWindow)];
  if (m.maxContextWindow && m.maxContextWindow !== m.contextWindow) parts.push(tSrc("上限 ") + tokenText(m.maxContextWindow));
  if (m.autoCompactTokenLimit) parts.push(tSrc("自动压缩 ") + tokenText(m.autoCompactTokenLimit));
  if (m.effectivePercent) parts.push(tSrc("有效 ") + m.effectivePercent + "%");
  return parts.join(" · ");
}
</script>

<template>
  <div>
    <div class="row" style="justify-content: space-between; margin-bottom: 6px">
      <span class="dim" style="font-size: 12px">{{ tSrc("共") }}{{ models.length }}{{ tSrc("个模型") }}{{ keyword ? tSrc("，匹配 ") + visible.length + tSrc(" 个") : "" }}
      </span>
      <n-input v-model:value="keywordProxy" size="tiny" clearable :placeholder="tSrc('搜索模型名')" style="width: 170px" />
    </div>

    <!-- 只有这块滚动，底部的展开/收起永远看得见 -->
    <div class="model-scroll">
      <div v-for="m in visible" :key="m.slug" class="model-row">
        <div class="model-line">
        <n-tooltip placement="top" :style="{ maxWidth: '340px' }">
          <template #trigger>
            <span class="mono model-name">{{ m.slug }}</span>
          </template>
          {{ contextTooltip(m) }}
        </n-tooltip>

        <n-tooltip placement="top" :style="{ maxWidth: '340px' }">
          <template #trigger>
            <n-tag size="tiny" :bordered="false" type="info">{{ compactTokens(m.contextWindow) }}</n-tag>
          </template>
          {{ contextTooltip(m) }}
        </n-tooltip>

        <n-tag
          v-for="lvl in m.reasoning ?? []"
          :key="lvl"
          size="tiny"
          :bordered="false"
          style="opacity: 0.75"
        >{{ lvl }}</n-tag>

        <n-tag v-if="lastVerdict(m.slug)" size="tiny" :bordered="false" :type="lastVerdict(m.slug) === 'ok' ? 'success' : 'error'">
          {{ lastVerdict(m.slug) === "ok" ? tSrc("通过") : tSrc("失败") }}
        </n-tag>
        </div>

        <n-button
          size="tiny"
          :loading="isProbing(m.slug)"
          :disabled="busy && !isProbing(m.slug)"
          @click="emit('test', m.slug)"
        >{{ tSrc('测试') }}</n-button>
      </div>

      <n-empty v-if="!models.length" :description="tSrc('还没有模型列表')" style="padding: 16px 0" />
    </div>

    <n-button
      v-if="hiddenCount > 0 || expanded"
      size="tiny"
      quaternary
      block
      style="margin-top: 6px"
      @click="emit('toggle-expand')"
    >{{ expanded ? tSrc("收起") : tSrc("展开其余 ") + hiddenCount + tSrc(" 个模型") }}</n-button>
  </div>
</template>
