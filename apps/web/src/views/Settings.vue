<script setup lang="ts">
import { NAlert, NButton, NCard, NCollapse, NCollapseItem, NSkeleton, NSpace, NTag } from "naive-ui";
import AdvancedSection from "@/components/settings/AdvancedSection.vue";
import AboutSection from "@/components/settings/AboutSection.vue";
import UpdateSourceSection from "@/components/settings/UpdateSourceSection.vue";
import ModelSection from "@/components/settings/ModelSection.vue";
import NetworkSection from "@/components/settings/NetworkSection.vue";
import RestartSection from "@/components/settings/RestartSection.vue";
import SecuritySection from "@/components/settings/SecuritySection.vue";
import TokenSection from "@/components/settings/TokenSection.vue";
import CompatSection from "@/components/settings/CompatSection.vue";
import { useSettings } from "@/composables/useSettings";
import { copyText } from "@/ui";
import { useI18n, tSrc } from "@/i18n/index.ts";

/* 设置页只做拼装：常用项在「常用」，技术项折叠进「高级」 */
const {
  data, hot, saving, busy, testResult, imageTest, imageTestSeconds, dirtyCount, egressBad,
  touch, reset, save, testProxy, runEgress, testImage
} = useSettings();
const { t } = useI18n();
</script>

<template>
  <div class="page has-sticky-bar">
    <n-card v-if="!data" size="small"><n-skeleton height="220px" /></n-card>

    <template v-else>
      <Transition name="slide-up" appear>
        <n-alert v-if="egressBad" type="error" :bordered="false">
          {{ t("settings.egressBad") }}
        </n-alert>
      </Transition>

      <n-card size="small" :title="t('settings.source')">
        <template #header-extra>
          <n-tag size="small" :bordered="false" :type="dirtyCount ? 'warning' : 'success'">
            {{ dirtyCount ? t("settings.unsaved", { n: dirtyCount }) : t("settings.synced") }}
          </n-tag>
        </template>
        <div class="mono dim" style="word-break: break-all">{{ data.configPath }}</div>
        <div class="row" style="margin-top: 8px">
          <n-button size="tiny" @click="copyText(data.configPath)">{{ t("common.copy") }}</n-button>
          <n-tag v-if="data.overridden.length" size="small" :bordered="false" type="warning">
            面板覆盖 {{ data.overridden.length }} 项（{{ data.overridden.join(", ") }}）
          </n-tag>
          <span class="dim" style="font-size: 12px">{{ tSrc('面板改的值会落库并回写 config.yaml，优先级高于文件') }}</span>
        </div>
      </n-card>

      <n-collapse :default-expanded-names="['net', 'token', 'model']" arrow-placement="right">
        <n-collapse-item :title="t('settings.network')" name="net">
          <template #header-extra><n-tag size="tiny" :bordered="false">{{ tSrc('常用') }}</n-tag></template>
          <NetworkSection
            :hot="hot"
            :busy="busy"
            :test-result="testResult"
            :on-touch="touch"
            :on-test="() => testProxy(true)"
            :on-egress="runEgress"
          />
        </n-collapse-item>

        <n-collapse-item :title="t('settings.token')" name="token">
          <template #header-extra><n-tag size="tiny" :bordered="false">hot</n-tag></template>
          <TokenSection :hot="hot" :on-touch="touch" />
        </n-collapse-item>

        <n-collapse-item :title="t('settings.compat')" name="compat">
          <template #header-extra><n-tag size="tiny" :bordered="false">hot</n-tag></template>
          <CompatSection :hot="hot" :on-touch="touch" />
        </n-collapse-item>

        <n-collapse-item :title="t('settings.model')" name="model">
          <template #header-extra><n-tag size="tiny" :bordered="false">{{ tSrc('常用') }}</n-tag></template>
          <n-space vertical :size="10">
            <ModelSection
              :hot="hot"
              :on-touch="touch"
              :testing-image="busy.is('image.test')"
              :test-seconds="imageTestSeconds"
              :image-test="imageTest"
              :on-test-image="testImage"
            />
            <n-alert type="info" :bordered="false">
              没有tSrc("默认推理模型")这一项：模型清单按账号实时从 <code>/models</code> 拉取，
              请求没写 model 时用并集里第一个；探活在「模型/探活」弹窗里从该账号的列表里选。
            </n-alert>
          </n-space>
        </n-collapse-item>

        <n-collapse-item :title="t('settings.security')" name="security">
          <template #header-extra><n-tag size="tiny" :bordered="false">{{ tSrc('安全') }}</n-tag></template>
          <SecuritySection />
        </n-collapse-item>

        <n-collapse-item :title="t('settings.advanced')" name="advanced">
          <template #header-extra><n-tag size="tiny" :bordered="false" type="warning">{{ tSrc('技术项') }}</n-tag></template>
          <AdvancedSection :hot="hot" :on-touch="touch" />
        </n-collapse-item>

        <n-collapse-item :title="t('settings.update')" name="update">
          <template #header-extra><n-tag size="tiny" :bordered="false">{{ tSrc('更新') }}</n-tag></template>
          <UpdateSourceSection :hot="hot" :on-touch="touch" />
        </n-collapse-item>

        <n-collapse-item :title="t('settings.about')" name="about">
          <template #header-extra><n-tag size="tiny" :bordered="false">{{ tSrc('版本') }}</n-tag></template>
          <AboutSection :version="String(data.version ?? '0.0.0')" />
        </n-collapse-item>

        <n-collapse-item :title="t('settings.restart')" name="restart">
          <template #header-extra><n-tag size="tiny" :bordered="false">{{ tSrc('只读') }}</n-tag></template>
          <RestartSection :restart="data.restart" :config-path="data.configPath" />
        </n-collapse-item>
      </n-collapse>

      <Transition name="slide-up">
        <div v-if="dirtyCount" class="sticky-bar">
          <n-tag size="small" type="warning" :bordered="false">{{ t("settings.unsaved", { n: dirtyCount }) }}</n-tag>
          <span class="dim bar-hint" style="font-size: 12px">{{ t("settings.saveHint") }}</span>
          <div class="bar-grow" />
          <n-button size="small" quaternary @click="reset()">{{ t("settings.revert") }}</n-button>
          <n-button type="primary" size="small" :loading="saving" @click="save()">{{ t("settings.saveNow") }}</n-button>
        </div>
      </Transition>
    </template>
  </div>
</template>
