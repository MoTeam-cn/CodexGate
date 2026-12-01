<script setup lang="ts">
import { NTag } from "naive-ui";
import { computed } from "vue";

const props = defineProps<{ verdict: string; engineOk?: number | null }>();

import { AUDIT } from "../labels";

const type = computed(() => (AUDIT[props.verdict]?.type ?? "default"));
const label = computed(() => (AUDIT[props.verdict]?.text ?? "未知"));
</script>

<template>
  <span class="row" style="gap: 4px">
    <n-tag size="small" :type="type" :bordered="false">{{ label }}</n-tag>
    <n-tag v-if="engineOk === 0" size="small" type="warning" :bordered="false">非官方引擎</n-tag>
    <n-tag v-else-if="engineOk === 1" size="small" :bordered="false">引擎正常</n-tag>
  </span>
</template>
