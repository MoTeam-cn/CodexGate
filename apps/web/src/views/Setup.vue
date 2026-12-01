<script setup lang="ts">
import { useI18n, tSrc } from "@/i18n/index.ts";
import { NAlert, NButton, NCard, NForm, NFormItem, NInput, NSpace, NTag } from "naive-ui";
import { computed, ref } from "vue";
import { authApi, getFingerprint, setTicket } from "@/api";
import { errText, toast } from "@/ui";

/**
 * 第一次访问：初始化系统。
 * 口令只以 scrypt 哈希存库，忘了只能走命令行重置 —— 这里要把话说清楚。
 */
const { t } = useI18n();
const emit = defineEmits<{ (e: "done"): void }>();

const password = ref("");
const confirm = ref("");
const busy = ref(false);
const error = ref("");
const fingerprint = ref(getFingerprint());

const strength = computed(() => {
  const v = password.value;
  if (v.length >= 16 && /[^a-zA-Z0-9]/.test(v)) return { text: tSrc("很强"), type: "success" as const };
  if (v.length >= 12) return { text: tSrc("够用"), type: "info" as const };
  if (v.length >= 8) return { text: tSrc("偏弱"), type: "warning" as const };
  return { text: tSrc("太短"), type: "error" as const };
});

async function submit(): Promise<void> {
  error.value = "";
  if (password.value.length < 8) {
    error.value = t("auth.passwordTooShort");
    return;
  }
  if (password.value !== confirm.value) {
    error.value = t("auth.passwordMismatch");
    return;
  }
  busy.value = true;
  try {
    const r = await authApi.setup(password.value);
    if (r?.ticket) setTicket(r.ticket);
    toast.success(tSrc("初始化完成"));
    emit("done");
  } catch (e) {
    error.value = errText(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <n-card size="small" :title="t('auth.setupTitle')" :style="{ maxWidth: '460px', margin: '48px auto' }">
    <n-space vertical :size="12">
      <n-alert type="info" :bordered="false">{{ tSrc("第一次使用，先给自己设一个") }}<b>{{ tSrc('面板口令') }}</b>{{ tSrc("。口令只以 scrypt 哈希保存在服务器，") }}<b>{{ tSrc('无法找回') }}</b>{{ tSrc('；忘了就得在服务器上执行') }} <code>node server/cli.ts reset-key</code>{{ tSrc("重置。") }}</n-alert>

      <n-form @submit.prevent="submit">
        <n-form-item :label="t('auth.password')" :show-feedback="false">
          <n-input v-model:value="password" type="password" show-password-on="click" :placeholder="tSrc('至少 8 位，建议 16 位以上')" @keyup.enter="submit" />
        </n-form-item>
        <div class="row" style="margin: 6px 0 10px">
          <n-tag size="tiny" :bordered="false" :type="strength.type">{{ strength.text }}</n-tag>
          <span class="dim" style="font-size: 11px">{{ tSrc("口令不会离开浏览器明文：走 ECDH+AES-GCM 加密通道") }}</span>
        </div>
        <n-form-item :label="t('auth.passwordAgain')" :show-feedback="false">
          <n-input v-model:value="confirm" type="password" show-password-on="click" @keyup.enter="submit" />
        </n-form-item>
      </n-form>

      <n-alert v-if="error" type="error" :bordered="false">{{ error }}</n-alert>

      <n-button type="primary" block :loading="busy" @click="submit">{{ t("auth.setup") }}</n-button>

      <div class="dim" style="font-size: 11px">{{ tSrc("服务器身份指纹") }}<code>{{ fingerprint || "—" }}</code>{{ tSrc("（首次信任后会钉住，指纹变化会拒绝连接）") }}</div>
    </n-space>
  </n-card>
</template>
