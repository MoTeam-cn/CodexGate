<script setup lang="ts">
import { tSrc } from "../../i18n/index.ts";
import { NAlert, NButton, NInput, NSpace, NTag } from "naive-ui";
import { ref } from "vue";
import { authApi, getBackend, getFingerprint, setTicket } from "@/api";
import { errText, toast } from "@/ui";

/**
 * 安全：改口令 / 退出登录 / 看服务器身份指纹。
 * 口令是单向 scrypt 哈希 —— 这里只允许知道旧口令才能改，没有找回。
 */
const current = ref("");
const next = ref("");
const confirm = ref("");
const busy = ref(false);
const error = ref("");
const fingerprint = getFingerprint();
const backend = getBackend();
/** 浏览器只在 https / localhost 下提供 WebCrypto；内网 http 走纯 JS 实现 */
const secureContext = typeof crypto !== "undefined" && !!crypto.subtle;

async function change(): Promise<void> {
  error.value = "";
  if (!current.value) { error.value = tSrc("请输入当前口令"); return; }
  if (next.value.length < 8) { error.value = tSrc("新口令至少 8 位"); return; }
  if (next.value !== confirm.value) { error.value = tSrc("两次输入不一致"); return; }
  busy.value = true;
  try {
    const r = await authApi.changePassword(current.value, next.value);
    if (r?.ticket) setTicket(r.ticket);
    current.value = "";
    next.value = "";
    confirm.value = "";
    toast.success(tSrc("口令已更新，其它设备需要用新口令或重新登录"));
  } catch (e) {
    error.value = errText(e);
  } finally {
    busy.value = false;
  }
}

function logout(): void {
  window.dispatchEvent(new Event("cgw:logout"));
}
</script>

<template>
  <n-space vertical :size="12">
    <n-alert type="info" :bordered="false">{{ tSrc("面板口令以") }}<b>{{ tSrc('scrypt 哈希') }}</b>{{ tSrc("存在服务器，不会下发、无法找回。忘了就在服务器执行") }}<code>node server/cli.ts reset-key</code>{{ tSrc("，然后重新初始化。") }}</n-alert>

    <div>
      <div class="field-label">{{ tSrc('通道加密实现') }}</div>
      <n-tag size="small" :bordered="false" :type="secureContext ? 'success' : 'warning'">
        {{ backend === "webcrypto" ? tSrc("WebCrypto（原生）") : tSrc("noble（纯 JS）") }}
      </n-tag>
      <span class="dim" style="font-size: 11px; margin-left: 6px">
        {{ secureContext ? tSrc("当前是安全上下文（https 或 localhost）") : tSrc("内网 http 打开：浏览器没有 crypto.subtle，自动用纯 JS 实现，功能一致、稍慢") }}
      </span>
    </div>

    <div>
      <div class="field-label">{{ tSrc('服务器身份指纹（首次访问即固定在浏览器）') }}</div>
      <n-tag size="small" :bordered="false" type="info"><span class="mono">{{ fingerprint || "—" }}</span></n-tag>
      <div class="dim" style="font-size: 11px; margin-top: 4px">{{ tSrc("每次握手服务端都用这个身份密钥给临时公钥签名；指纹一变浏览器就拒绝连接（防中间人）。") }}</div>
    </div>

    <div>
      <div class="field-label">{{ tSrc('修改口令') }}</div>
      <n-input v-model:value="current" type="password" show-password-on="click" size="small" :placeholder="tSrc('当前口令')" />
      <div class="row" style="margin-top: 6px">
        <n-input v-model:value="next" type="password" show-password-on="click" size="small" :placeholder="tSrc('新口令（≥8 位）')" />
        <n-input v-model:value="confirm" type="password" show-password-on="click" size="small" :placeholder="tSrc('再输一次')" />
      </div>
      <n-alert v-if="error" type="error" :bordered="false" style="margin-top: 6px">{{ error }}</n-alert>
      <div class="row" style="margin-top: 8px">
        <n-button size="small" type="primary" :loading="busy" @click="change">{{ tSrc('保存新口令') }}</n-button>
        <n-button size="small" quaternary @click="logout">{{ tSrc('退出登录') }}</n-button>
        <span class="dim" style="font-size: 11px">{{ tSrc('改口令会吊销所有登录票据') }}</span>
      </div>
    </div>
  </n-space>
</template>
