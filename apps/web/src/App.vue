<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref } from "vue";
import {
  NAlert, NButton, NCard, NConfigProvider, NDialogProvider, NDrawer, NDrawerContent,
  NForm, NFormItem, NInput, NMenu, NMessageProvider,
  NModal, NNotificationProvider, NSpin, darkTheme, dateZhCN, zhCN
} from "naive-ui";
import AppHeader from "./components/layout/AppHeader.vue";
import ProgressTop from "./components/layout/ProgressTop.vue";
import UiBridge from "./components/UiBridge.vue";
import { UnauthorizedError, call, clearToken, getToken, setToken } from "./api";
import { useHashRoute } from "./composables/useHashRoute.ts";
import { netPulse } from "./composables/useNetActivity.ts";
import { useIsMobile } from "./useMedia";
import { errText, toast } from "./ui";

const Overview = defineAsyncComponent(() => import("./views/Overview.vue"));
const Accounts = defineAsyncComponent(() => import("./views/Accounts.vue"));
const Keys = defineAsyncComponent(() => import("./views/Keys.vue"));
const Logs = defineAsyncComponent(() => import("./views/Logs.vue"));
const Sticky = defineAsyncComponent(() => import("./views/Sticky.vue"));
const Runtime = defineAsyncComponent(() => import("./views/Runtime.vue"));
const Settings = defineAsyncComponent(() => import("./views/Settings.vue"));

const VIEWS: Array<{ key: string; label: string; comp: any }> = [
  { key: "overview", label: "概览", comp: Overview },
  { key: "accounts", label: "号池", comp: Accounts },
  { key: "keys", label: "API Key", comp: Keys },
  { key: "logs", label: "请求日志", comp: Logs },
  { key: "sticky", label: "会话绑定", comp: Sticky },
  { key: "runtime", label: "运行日志", comp: Runtime },
  { key: "settings", label: "设置", comp: Settings }
];

const isMobile = useIsMobile();
const { current, go: routeGo } = useHashRoute(VIEWS.map((v) => v.key), "overview");
const authed = ref(false);
const checking = ref(true);
const drawerOpen = ref(false);
const tokenModal = ref(false);
const tokenInput = ref("");
const loginError = ref("");
const loginInput = ref("");

const menuOptions = computed(() => VIEWS.map((v) => ({ key: v.key, label: v.label })));
const viewComp = computed(() => VIEWS.find((v) => v.key === current.value)?.comp ?? Overview);
const currentLabel = computed(() => VIEWS.find((v) => v.key === current.value)?.label ?? "");

const themeOverrides = {
  common: {
    primaryColor: "#4c8dff",
    primaryColorHover: "#6ba1ff",
    primaryColorPressed: "#3b78e0",
    borderRadius: "8px"
  },
  Card: { paddingSmall: isMobile.value ? "10px 12px" : "16px 18px" }
};

async function verify(): Promise<boolean> {
  if (!getToken()) { authed.value = false; checking.value = false; return false; }
  try {
    await call("overview");
    authed.value = true;
    loginError.value = "";
    return true;
  } catch (e) {
    if (e instanceof UnauthorizedError) {
      clearToken();
      authed.value = false;
      loginError.value = "密钥无效，请重新输入";
    } else {
      loginError.value = errText(e);
      authed.value = false;
    }
    return false;
  } finally {
    checking.value = false;
  }
}

function submitLogin(): void {
  const v = loginInput.value.trim();
  if (!v) { toast.warn("先填面板密钥"); return; }
  setToken(v);
  loginInput.value = "";
  void verify().then((ok) => { if (ok) toast.success("已登录"); });
}

function submitTokenChange(): void {
  const v = tokenInput.value.trim();
  if (!v) return;
  setToken(v);
  tokenModal.value = false;
  tokenInput.value = "";
  void verify().then((ok) => { if (ok) toast.success("密钥已更新"); });
}

/** 切页：写 hash（刷新后能回到同一页）+ 给顶部进度条一个脉冲 */
function go(key: string): void {
  if (key !== current.value) netPulse();
  routeGo(key);
  drawerOpen.value = false;
}

onMounted(() => { void verify(); });
</script>

<template>
  <n-config-provider :theme="darkTheme" :locale="zhCN" :date-locale="dateZhCN" :theme-overrides="themeOverrides">
    <n-message-provider :max="3" placement="top">
      <n-dialog-provider>
        <n-notification-provider :max="4" placement="bottom-right">
          <ui-bridge />
          <ProgressTop />

          <div class="app-shell">
            <AppHeader
              :authed="authed"
              :is-mobile="isMobile"
              :current="current"
              :current-label="currentLabel"
              :menu-options="menuOptions"
              @go="go"
              @open-drawer="drawerOpen = true"
              @open-token="tokenModal = true"
            />

            <main class="app-main" :style="{ padding: isMobile ? '10px' : '16px 20px' }">
              <n-spin v-if="checking" size="large" style="display: block; margin: 80px auto" />

              <n-card v-else-if="!authed" size="small" title="面板登录" :style="{ maxWidth: '420px', margin: '40px auto' }">
                <n-form @submit.prevent="submitLogin">
                  <n-form-item label="面板密钥" :show-feedback="false">
                    <n-input
                      v-model:value="loginInput"
                      type="password"
                      show-password-on="click"
                      placeholder="cgk_... 或 ADMIN_TOKEN"
                      @keyup.enter="submitLogin"
                    />
                  </n-form-item>
                  <n-alert v-if="loginError" type="error" :bordered="false" style="margin-top: 10px">
                    {{ loginError }}
                  </n-alert>
                  <n-button type="primary" block style="margin-top: 12px" @click="submitLogin">进入面板</n-button>
                  <div class="dim" style="margin-top: 10px; font-size: 12px">
                    首次启动时日志里会打印 cgk_ 开头的密钥，也可以用 ADMIN_TOKEN 固定。
                  </div>
                </n-form>
              </n-card>

              <Transition v-else name="fade" mode="out-in" appear>
                <component :is="viewComp" :key="current" />
              </Transition>
            </main>
          </div>

          <n-drawer v-model:show="drawerOpen" :width="220" placement="left">
            <n-drawer-content title="CodexGate" closable>
              <n-menu :value="current" :options="menuOptions" @update:value="go" />
            </n-drawer-content>
          </n-drawer>

          <n-modal
            v-model:show="tokenModal"
            preset="card"
            title="更换面板密钥"
            :style="{ maxWidth: '420px', width: '92vw' }"
          >
            <n-input v-model:value="tokenInput" type="password" show-password-on="click" placeholder="cgk_..." @keyup.enter="submitTokenChange" />
            <template #footer>
              <div style="display: flex; justify-content: flex-end; gap: 8px">
                <n-button @click="tokenModal = false">取消</n-button>
                <n-button type="primary" @click="submitTokenChange">保存</n-button>
              </div>
            </template>
          </n-modal>
        </n-notification-provider>
      </n-dialog-provider>
    </n-message-provider>
  </n-config-provider>
</template>
