<script setup lang="ts">
import { NAlert, NButton, NInput, NModal, NRadioButton, NRadioGroup, NSpace, NStep, NSteps, NTabPane, NTabs, NTag } from "naive-ui";
import { ref } from "vue";
import { useOAuthLogin } from "../../composables/useOAuthLogin";
import { copyText } from "../../ui";
import { useBusy } from "../../busy";

/**
 * 添加账号弹窗（不占页面版面）。
 * 三种方式并列：OAuth 手动粘贴（服务器部署）/ OAuth 自动回调（本机）/ 令牌导入。
 */
const props = defineProps<{ show: boolean; onAdded: () => Promise<void> | void }>();
const emit = defineEmits<{ (e: "update:show", v: boolean): void }>();

const tab = ref("login");
const rtToken = ref("");
const apiKey = ref("");
const apiName = ref("");
const busy = useBusy();

const {
  mode, authUrl, redirectUri, pending, polling, result, manualInput,
  starting, submitting, checking, stepCurrent, regionBlocked,
  begin, checkNow, cancel, submitManual, importRefreshToken, importApiKey
} = useOAuthLogin(async () => {
  await props.onAdded();
  emit("update:show", false);
});
</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    title="添加账号"
    :style="{ maxWidth: '660px', width: '94vw' }"
    @update:show="(v: boolean) => emit('update:show', v)"
  >
    <n-tabs v-model:value="tab" type="line" animated>
      <n-tab-pane name="login" tab="OAuth 登录">
        <n-space vertical :size="12">
          <n-radio-group v-model:value="mode" size="small">
            <n-radio-button value="manual">服务器部署 · 手动粘贴</n-radio-button>
            <n-radio-button value="auto">本机运行 · 自动回调</n-radio-button>
          </n-radio-group>

          <n-alert v-if="mode === 'manual'" type="info" :bordered="false">
            不需要网关开放任何端口：生成链接 → 在自己浏览器打开并授权 → 浏览器会跳到
            <code>127.0.0.1:1455/auth/callback?code=…&amp;state=…</code>（<b>页面打不开是正常的</b>）→
            把地址栏整条地址粘回来提交。
          </n-alert>
          <n-alert v-else type="info" :bordered="false">
            网关与浏览器在同一台机器时用这个：本机 1455 端口接手回调，授权后自动建号。
          </n-alert>

          <n-steps size="small" :current="stepCurrent">
            <n-step title="生成链接" :description="mode === 'manual' ? '复制到任意浏览器' : '自动打开浏览器'" />
            <n-step title="授权登录" description="在 OpenAI 页面确认" />
            <n-step title="完成" :description="mode === 'manual' ? '粘贴回调地址' : '自动收尾'" />
          </n-steps>

          <n-space>
            <n-button type="primary" :loading="starting" @click="begin()">
              {{ mode === "manual" ? "生成授权链接" : "生成并打开" }}
            </n-button>
            <n-button :disabled="!authUrl" :loading="checking" @click="checkNow()">检查结果</n-button>
            <n-button quaternary :disabled="!authUrl" @click="cancel()">取消</n-button>
            <n-tag v-if="polling" size="small" type="info" :bordered="false">等待授权中…</n-tag>
            <n-tag v-if="pending" size="small" :bordered="false">待处理 {{ pending }} 个</n-tag>
          </n-space>

          <template v-if="authUrl">
            <n-input :value="authUrl" readonly type="textarea" :autosize="{ minRows: 2, maxRows: 4 }" />
            <div class="row">
              <n-button size="tiny" @click="copyText(authUrl)">复制链接</n-button>
              <span class="dim mono" style="font-size: 11px; word-break: break-all">回调地址 {{ redirectUri }}</span>
            </div>
          </template>

          <template v-if="mode === 'manual'">
            <n-input
              v-model:value="manualInput"
              type="textarea"
              :autosize="{ minRows: 3, maxRows: 6 }"
              placeholder="粘贴跳转后的完整地址（含 code 与 state），或只粘授权码"
            />
            <n-space>
              <n-button type="primary" :loading="submitting" @click="submitManual()">提交</n-button>
              <span class="dim" style="font-size: 12px">授权码只能用一次；已被自动回调用掉的话不用重复提交。</span>
            </n-space>
          </template>

          <Transition name="slide-up">
            <n-alert v-if="result" :type="result.ok ? 'success' : 'error'" :bordered="false">
              {{ result.ok ? "账号 #" + result.accountId + " " + result.message : result.message }}
            </n-alert>
          </Transition>
          <Transition name="slide-up">
            <n-alert v-if="regionBlocked" type="warning" :bordered="false">
              换票被地区拦截：到「设置 → 网络与出口」配好境外代理并「测试连通性」后重试。
              登录走 <code>auth.openai.com</code>，与普通请求同样受出口地区限制。
            </n-alert>
          </Transition>
        </n-space>
      </n-tab-pane>

      <n-tab-pane name="token" tab="导入令牌">
        <n-space vertical :size="10">
          <n-input v-model:value="rtToken" type="textarea" :autosize="{ minRows: 3, maxRows: 6 }" placeholder="粘贴 refresh_token" />
          <n-button
            type="primary"
            :loading="busy.is('import.token')"
            @click="busy.run('import.token', async () => { if (await importRefreshToken(rtToken)) rtToken = ''; })"
          >导入</n-button>
          <span class="dim" style="font-size: 12px">已存在的账号只更新令牌，不会重复建号。</span>
        </n-space>
      </n-tab-pane>

      <n-tab-pane name="apikey" tab="API Key">
        <n-space vertical :size="10">
          <n-input v-model:value="apiName" placeholder="备注名称（可留空）" />
          <n-input v-model:value="apiKey" placeholder="sk-…（走 api.openai.com，没有用量接口）" />
          <n-button
            type="primary"
            :loading="busy.is('import.apikey')"
            @click="busy.run('import.apikey', async () => { if (await importApiKey(apiKey, apiName)) { apiKey = ''; apiName = ''; } })"
          >导入</n-button>
        </n-space>
      </n-tab-pane>
    </n-tabs>
  </n-modal>
</template>
