<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref } from "vue";
import {
  NButton, NCard, NConfigProvider, NDialogProvider, NDrawer, NDrawerContent,
  NMenu, NMessageProvider, NNotificationProvider, NSpin, darkTheme, dateZhCN, zhCN
} from "naive-ui";
import AppHeader from "./components/layout/AppHeader.vue";
import ProgressTop from "./components/layout/ProgressTop.vue";
import UiBridge from "./components/UiBridge.vue";
import Login from "./views/Login.vue";
import Setup from "./views/Setup.vue";
import { authApi, call, dropChannel, ensureChannel, setTicket } from "./api";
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

/** 启动流程：握手 → 判断是否初始化 → 票据/口令登录 → 进面板 */
type Stage = "checking" | "setup" | "login" | "ready" | "fatal";
const stage = ref<Stage>("checking");
const fatal = ref("");

const isMobile = useIsMobile();
const { current, go: routeGo } = useHashRoute(VIEWS.map((v) => v.key), "overview");
const drawerOpen = ref(false);

const menuOptions = computed(() => VIEWS.map((v) => ({ key: v.key, label: v.label })));
const viewComp = computed(() => VIEWS.find((v) => v.key === current.value)?.comp ?? Overview);
const currentLabel = computed(() => VIEWS.find((v) => v.key === current.value)?.label ?? "");

const themeOverrides = {
  common: { primaryColor: "#4c8dff", primaryColorHover: "#6ba1ff", primaryColorPressed: "#3b78e0", borderRadius: "8px" },
  Card: { paddingSmall: isMobile.value ? "10px 12px" : "16px 18px" }
};

async function boot(): Promise<void> {
  stage.value = "checking";
  try {
    await ensureChannel();
    const st = await authApi.status();
    if (!st.initialized) {
      stage.value = "setup";
      return;
    }
    if (st.authed) {
      stage.value = "ready";
      return;
    }
    /* 会话没认证：试试持久票据自动登录 */
    try {
      const r = await authApi.loginWithTicket();
      if (r?.ticket) setTicket(r.ticket);
      stage.value = "ready";
      return;
    } catch {
      stage.value = "login";
    }
  } catch (e) {
    fatal.value = errText(e);
    stage.value = "fatal";
  }
}

async function logout(): Promise<void> {
  try {
    await authApi.logout();
  } catch { /* 忽略 */ }
  setTicket("");
  dropChannel();
  stage.value = "login";
  toast.success("已退出登录");
}

/** 切页：写 hash（刷新后回到同一页）+ 顶部进度条脉冲 */
function go(key: string): void {
  if (key !== current.value) netPulse();
  routeGo(key);
  drawerOpen.value = false;
}

onMounted(() => { void boot(); });

/* 让设置页里"退出登录"能回到登录态 */
defineExpose({ logout });
window.addEventListener("cgw:logout", () => void logout());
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
              :authed="stage === 'ready'"
              :is-mobile="isMobile"
              :current="current"
              :current-label="currentLabel"
              :menu-options="menuOptions"
              @go="go"
              @open-drawer="drawerOpen = true"
              @logout="logout"
            />

            <main class="app-main" :style="{ padding: isMobile ? '10px' : '16px 20px' }">
              <n-spin v-if="stage === 'checking'" size="large" style="display: block; margin: 80px auto" />

              <n-card v-else-if="stage === 'fatal'" size="small" title="无法连接服务器" :style="{ maxWidth: '460px', margin: '48px auto' }">
                <div class="dim">{{ fatal }}</div>
                <n-button style="margin-top: 12px" @click="boot()">重试</n-button>
              </n-card>

              <Setup v-else-if="stage === 'setup'" @done="boot()" />
              <Login v-else-if="stage === 'login'" @done="boot()" />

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
        </n-notification-provider>
      </n-dialog-provider>
    </n-message-provider>
  </n-config-provider>
</template>
