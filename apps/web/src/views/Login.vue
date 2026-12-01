<script setup lang="ts">
import { NAlert, NButton, NCard, NForm, NFormItem, NInput, NSpace } from "naive-ui";
import { onMounted, ref } from "vue";
import { authApi, forgetPin, getFingerprint, getTicket, setTicket } from "../api";
import { errText, toast } from "../ui";

/**
 * 登录：优先用持久票据自动进入（服务重启后也不用重输），票据失效才要口令。
 */
const emit = defineEmits<{ (e: "done"): void }>();

const password = ref("");
const busy = ref(false);
const error = ref("");
const hint = ref("");
const fingerprint = ref(getFingerprint());

async function tryTicket(): Promise<void> {
  if (!getTicket()) return;
  busy.value = true;
  try {
    await authApi.loginWithTicket();
    emit("done");
  } catch {
    hint.value = "登录票据已失效，请输入口令";
  } finally {
    busy.value = false;
  }
}

async function submit(): Promise<void> {
  error.value = "";
  if (!password.value) {
    error.value = "请输入口令";
    return;
  }
  busy.value = true;
  try {
    const r = await authApi.login(password.value);
    if (r?.ticket) setTicket(r.ticket);
    password.value = "";
    emit("done");
  } catch (e) {
    error.value = errText(e);
  } finally {
    busy.value = false;
  }
}

function trustNewPin(): void {
  forgetPin();
  toast.info("已清除旧指纹，刷新后重新信任");
  location.reload();
}

onMounted(() => { void tryTicket(); });
</script>

<template>
  <n-card size="small" title="面板登录" :style="{ maxWidth: '440px', margin: '48px auto' }">
    <n-space vertical :size="12">
      <n-form @submit.prevent="submit">
        <n-form-item label="面板口令" :show-feedback="false">
          <n-input v-model:value="password" type="password" show-password-on="click" placeholder="初始化时设置的口令" @keyup.enter="submit" />
        </n-form-item>
      </n-form>

      <n-alert v-if="hint" type="warning" :bordered="false">{{ hint }}</n-alert>
      <n-alert v-if="error" type="error" :bordered="false">{{ error }}</n-alert>

      <n-button type="primary" block :loading="busy" @click="submit">进入面板</n-button>

      <div class="dim" style="font-size: 11px">
        忘了口令？在服务器执行 <code>node server/cli.ts reset-key</code> 后重新初始化。
      </div>
      <div class="dim" style="font-size: 11px">
        指纹 <code>{{ fingerprint || "—" }}</code>
        <n-button text size="tiny" style="margin-left: 6px" @click="trustNewPin">信任新指纹</n-button>
      </div>
    </n-space>
  </n-card>
</template>
