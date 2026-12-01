<script setup lang="ts">
import { tSrc } from "../../i18n/index.ts";
import { NInput, NInputNumber, NSpace, NSwitch } from "naive-ui";

/**
 * 更新检查的数据源配置。
 * 国内连不上 api.github.com 时把 updateApiBase 换成镜像（例如 https://api.kkgithub.com）。
 */
defineProps<{ hot: Record<string, any>; onTouch: (k: string) => void }>();
</script>

<template>
  <n-space vertical :size="10">
    <div>
      <div class="field-label">{{ tSrc('仓库（owner/repo）') }}</div>
      <n-input v-model:value="hot.updateRepo" size="small" placeholder="MoTeam-cn/CodexGate" @update:value="onTouch('updateRepo')" />
    </div>

    <div>
      <div class="field-label">{{ tSrc('GitHub API 基址（连不上就换镜像）') }}</div>
      <n-input v-model:value="hot.updateApiBase" size="small" placeholder="https://api.github.com" @update:value="onTouch('updateApiBase')" />
      <div class="dim" style="font-size: 11px; margin-top: 4px">{{ tSrc("国内可填镜像，例如") }}<code>https://api.kkgithub.com</code>{{ tSrc("或自建反代；留空用官方地址。") }}</div>
    </div>

    <div class="row" style="gap: 16px; flex-wrap: wrap">
      <div>
        <div class="field-label">{{ tSrc('服务端查询走代理') }}</div>
        <n-switch v-model:value="hot.updateUseProxy" size="small" @update:value="onTouch('updateUseProxy')" />
        <span class="dim" style="font-size: 11px; margin-left: 6px">{{ tSrc('用「网络与出口」那个代理') }}</span>
      </div>
      <div style="width: 150px">
        <div class="field-label">{{ tSrc('服务端缓存（秒）') }}</div>
        <n-input-number
          :value="hot.updateCacheSec" :min="30" :step="3600" size="small" style="width: 100%"
          @update:value="(v: number | null) => { hot.updateCacheSec = v; onTouch('updateCacheSec'); }"
        />
      </div>
    </div>

    <div class="dim" style="font-size: 11px">{{ tSrc("面板里的检查先问服务端（可走代理/镜像），服务端也不通时浏览器直连 api.github.com 兜底；结果都在浏览器缓存 6 小时。") }}</div>
  </n-space>
</template>
