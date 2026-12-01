<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref } from "vue";
import {
  NButton, NCard, NConfigProvider, NDialogProvider, NDrawer, NDrawerContent,
  NMenu, NMessageProvider, NNotificationProvider, NSpin, darkTheme, dateZhCN, zhCN
} from "naive-ui";
import AppHeader from "@/components/layout/AppHeader.vue";
import ProgressTop from "@/components/layout/ProgressTop.vue";
import UiBridge from "@/components/UiBridge.vue";
import Login from "@/views/Login.vue";
import Setup from "@/views/Setup.vue";
import { authApi, call, dropChannel, ensureChannel, setTicket } from "@/api";
import { checkForUpdate } from "@/composables/useUpdateCheck.ts";
import { useHashRoute } from "@/composables/useHashRoute.ts";
import { useI18n, tSrc } from "@/i18n/index.ts";
import { dateEnUS, enUS } from "naive-ui";
import { netPulse } from "@/composables/useNetActivity.ts";
import { useIsMobile } from "@/useMedia";
import { errText, toast } from "@/ui";

const { t, locale } = useI18n();

const Overview = defineAsyncComponent(() => import("@/views/Overview.vue"));
const Accounts = defineAsyncComponent(() => import("@/views/Accounts.vue"));
const Keys = defineAsyncComponent(() => import("@/views/Keys.vue"));
const Logs = defineAsyncComponent(() => import("@/views/Logs.vue"));
const Sticky = defineAsyncComponent(() => import("@/views/Sticky.vue"));
const Runtime = defineAsyncComponent(() => import("@/views/Runtime.vue"));
const Settings = defineAsyncComponent(() => import("@/views/Settings.vue"));

const VIEWS = computed<Array<{ key: string; label: string; comp: any }>>(() => [
  { key: "overview", label: t("nav.overview"), comp: Overview },
  { key: "accounts", label: t("nav.accounts"), comp: Accounts },
  { key: "keys", label: t("nav.keys"), comp: Keys },
  { key: "logs", label: t("nav.logs"), comp: Logs },
  { key: "sticky", label: t("nav.sticky"), comp: Sticky },
  { key: "runtime", label: t("nav.runtime"), comp: Runtime },
  { key: "settings", label: t("nav.settings"), comp: Settings }
] as Array<{ key: string; label: string; comp: any }>);

/** 启动流程：握手 → 判断是否初始化 → 票据/口令登录 → 进面板 */
type Stage = "checking" | "setup" | "login" | "ready" | "fatal";
const stage = ref<Stage>("checking");
const fatal = ref("");
/** 403：有身份但被拒（票据吊销等），单独一屏，不静默重试 */
const forbidden = ref("");
/** 后端版本（顶栏显示 + 更新检查的对比基准） */
const version = ref("0.0.0");

const isMobile = useIsMobile();
const { current, go: routeGo } = useHashRoute(VIEWS.value.map((v) => v.key), "overview");
const drawerOpen = ref(false);

const menuOptions = computed(() => VIEWS.value.map((v) => ({ key: v.key, label: v.label })));
/** 未知路由 → 404 页（绝不兜底首页） */
const viewComp = computed(() => VIEWS.value.find((v) => v.key === current.value)?.comp ?? null);
const currentLabel = computed(() => VIEWS.value.find((v) => v.key === current.value)?.label ?? "");

const themeOverrides = {
  common: {
    primaryColor: "#4c8dff",
    primaryColorHover: "#6ba1ff",
    primaryColorPressed: "#3b78e0",
    borderRadius: "8px",
    fontFamily: 'var(--font-sans)',
    fontFamilyMono: 'var(--font-mono)'
  },
  Card: { paddingSmall: isMobile.value ? "10px 12px" : "16px 18px" }
};

async function boot(): Promise<void> {
  stage.value = "checking";
  try {
    await ensureChannel();
    const st = await authApi.status();
    if (st?.version) {
      version.value = String(st.version);
      /* 更新检查：结果缓存 6 小时，这里不 await，别拖慢首屏 */
      void checkForUpdate(version.value);
    }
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
  forbidden.value = "";
  try {
    await authApi.logout();
  } catch { /* 忽略 */ }
  setTicket("");
  dropChannel();
  stage.value = "login";
  toast.success(t("auth.logout"));
}

/** 切页：写 hash（刷新后回到同一页）+ 顶部进度条脉冲 */
function go(key: string): void {
  forbidden.value = "";
  if (key !== current.value) netPulse();
  routeGo(key);
  drawerOpen.value = false;
}

onMounted(() => { void boot(); });

/* 让设置页里退出登录能回到登录态 */
defineExpose({ logout });
window.addEventListener("cgw:logout", () => void logout());
window.addEventListener("cgw:forbidden", (e: Event) => {
  forbidden.value = (e as CustomEvent).detail || t("err.forbiddenTitle");
});
</script>

<template>
  <n-config-provider :theme="darkTheme" :locale="locale === 'zh' ? zhCN : enUS" :date-locale="locale === 'zh' ? dateZhCN : dateEnUS" :theme-overrides="themeOverrides">
    <n-message-provider :max="3" placement="top">
      <n-dialog-provider>
        <n-notification-provider :max="4" placement="bottom-right">
          <ui-bridge />
          <ProgressTop />

          <div class="app-shell">
            <AppHeader
              :version="version"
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

              <n-card v-else-if="stage === 'fatal'" size="small" :title="t('auth.fatal')" :style="{ maxWidth: '460px', margin: '48px auto' }">
                <div class="dim">{{ fatal }}</div>
                <n-button style="margin-top: 12px" @click="boot()">{{ t("common.retry") }}</n-button>
              </n-card>

              <Setup v-else-if="stage === 'setup'" @done="boot()" />
              <Login v-else-if="stage === 'login'" @done="boot()" />

              <Forbidden
                v-else-if="forbidden"
                :message="forbidden"
                @login="() => { forbidden = ''; void logout(); }"
              />

              <NotFound v-else-if="!viewComp" @home="go('overview')" />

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
