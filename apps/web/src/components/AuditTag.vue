<script setup lang="ts">
import { tSrc } from "../i18n/index.ts";
import { NTag } from "naive-ui";
import { computed } from "vue";

const props = defineProps<{ verdict: string; engineOk?: number | null }>();

import { auditOf } from "@/labels";

const type = computed(() => auditOf(props.verdict).type);
const label = computed(() => auditOf(props.verdict).text);
</script>

<template>
  <span class="row" style="gap: 4px">
    <n-tag size="small" :type="type" :bordered="false">{{ label }}</n-tag>
    <n-tag v-if="engineOk === 0" size="small" type="warning" :bordered="false">{{ tSrc('非官方引擎') }}</n-tag>
    <n-tag v-else-if="engineOk === 1" size="small" :bordered="false">{{ tSrc('引擎正常') }}</n-tag>
  </span>
</template>
