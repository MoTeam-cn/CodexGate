<script setup lang="ts">
import { useDialog, useMessage, useNotification } from "naive-ui";
import { bindUi } from "../ui";

/* 唯一目的：在 provider 内部把三个 API 接到全局桥上，然后什么都不渲染 */
bindUi(useMessage(), useDialog(), useNotification());
</script>

<template><span style="display: none" /></template>
