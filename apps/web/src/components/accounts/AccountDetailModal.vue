<script setup lang="ts">
import { NAlert, NButton, NCheckbox, NCollapse, NCollapseItem, NDescriptions, NDescriptionsItem, NModal, NSpace, NTag, NTooltip } from "naive-ui";
import { computed, ref, watch } from "vue";
import { call, fmtTime, type AccountRow } from "@/api";
import { authModeOf, creditsText, durationText, fmtShort, planText, resetText, statusOf, tzName } from "@/labels";
import { useIsMobile } from "@/useMedia";
import TipCard from "@/components/ui/TipCard.vue";
import { useI18n, tSrc } from "@/i18n/index.ts";
import { errText, toast } from "@/ui.ts";

/** 网关开放的接口（和 account.protocols 取值一一对应） */
const PROTOCOLS = ["responses", "chat", "images", "models", "usage"] as const;

/** 账号详情：额度窗口、调用开关、消费控制、重置券、模型可用性、原始响应 */
const props = defineProps<{
  account: AccountRow | null;
  show: boolean;
  busyUsage: boolean;
  onRefreshUsage: (id: number) => void;
  onClose: () => void;
}>();

const isMobile = useIsMobile();
const { t } = useI18n();
const saving = ref(false);

/** 本地副本：勾选后立刻保存，避免详情弹窗和列表状态打架 */
const protocols = ref<string[]>([]);
watch(() => props.account?.id, () => {
  protocols.value = [...(props.account?.protocols ?? [])];
}, { immediate: true });

async function saveProtocols(): Promise<void> {
  const id = props.account?.id;
  if (!id) return;
  saving.value = true;
  try {
    await call("account.update", { id, protocols: protocols.value });
    toast.success(t("settings.saved"));
    props.onRefreshUsage?.(id);
  } catch (e) {
    toast.error(errText(e));
  } finally {
    saving.value = false;
  }
}
const u = computed(() => props.account?.usage ?? null);
const status = computed(() => statusOf(props.account?.status ?? ""));
const credits = computed(() => creditsText(u.value, props.account?.creditsBalance));

function pctType(pct: number): "success" | "warning" | "error" {
  return pct >= 95 ? "error" : pct >= 80 ? "warning" : "success";
}
</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    :title="tSrc('账号详情')"
    :style="{ maxWidth: '720px', width: '94vw' }"
    @update:show="(v: boolean) => { if (!v) onClose(); }"
  >
    <template v-if="account">
      <n-descriptions :column="isMobile ? 1 : 2" size="small" bordered label-placement="left">
        <n-descriptions-item :label="tSrc('账号')">{{ account.name || tSrc("未命名") }} #{{ account.id }}</n-descriptions-item>
        <n-descriptions-item :label="tSrc('状态')">
          <n-tag size="small" :bordered="false" :type="status.type">{{ status.text }}</n-tag>
        </n-descriptions-item>
        <n-descriptions-item :label="tSrc('邮箱')">{{ u?.email ?? account.email ?? "—" }}</n-descriptions-item>
        <n-descriptions-item :label="tSrc('套餐')">{{ planText(u?.planType ?? account.planType) }}</n-descriptions-item>
        <n-descriptions-item :label="tSrc('登录方式')">{{ authModeOf(account.authMode) }}</n-descriptions-item>
        <n-descriptions-item :label="tSrc('账号标识')">
          <span class="mono" style="font-size: 11px">{{ u?.accountId ?? account.accountId ?? "—" }}</span>
        </n-descriptions-item>
        <n-descriptions-item :label="t('account.protocols')" :span="isMobile ? 1 : 2">
          <div class="stack" style="gap: 6px">
            <div class="row" style="gap: 12px; flex-wrap: wrap">
              <n-checkbox
                v-for="p in PROTOCOLS" :key="p"
                :checked="protocols.includes(p)"
                @update:checked="(on: boolean) => {
                  const i = protocols.indexOf(p);
                  if (on && i < 0) protocols.push(p);
                  if (!on && i >= 0) protocols.splice(i, 1);
                }"
              >{{ p === "responses" ? "Responses" : p === "chat" ? "Chat" : p === "images" ? "Images" : p === "models" ? "Models" : "Usage" }}</n-checkbox>
              <span class="dim" style="font-size: 11px">{{ protocols.length ? "" : t("account.protocolsAll") }}</span>
            </div>
            <div class="row" style="gap: 8px; align-items: center">
              <n-button size="tiny" :loading="saving" @click="saveProtocols">{{ t("common.save") }}</n-button>
              <n-button size="tiny" quaternary @click="protocols = []">{{ t("account.protocolsAll") }}</n-button>
            </div>
          </div>
        </n-descriptions-item>
      </n-descriptions>

      <template v-if="u">
        <div class="dim" style="margin: 14px 0 6px; font-weight: 600">{{ tSrc('额度') }}</div>
        <n-descriptions :column="1" size="small" bordered label-placement="left">
          <n-descriptions-item :label="tSrc('5H 额度')">
            <div class="cell-line">
              <n-tag size="tiny" :bordered="false" :type="pctType(u.primary.usedPercent ?? 0)">{{ tSrc("已用") }}{{ u.primary.usedPercent ?? 0 }}%</n-tag>
              <n-tag size="tiny" :bordered="false">{{ durationText(u.primary.windowSec) }}</n-tag>
              <n-tooltip placement="top">
                <template #trigger><span class="dim">{{ resetText(u.primary.resetAt) }}{{ tSrc("后重置") }}</span></template>
                <TipCard
                  :title="tSrc('5H 额度重置')"
                  :tags="[{ text: tSrc('已用 ') + (u.primary.usedPercent ?? 0) + '%', type: 'info' }, { text: tSrc('窗口 ') + durationText(u.primary.windowSec), type: 'default' }]"
                  :rows="[
                    { label: tSrc('重置'), value: fmtShort(u.primary.resetAt), strong: true },
                    { label: tSrc('时区'), value: tzName(), dim: true },
                    { label: tSrc('距现在'), value: resetText(u.primary.resetAt), strong: true }
                  ]"
                />
              </n-tooltip>
            </div>
          </n-descriptions-item>
          <n-descriptions-item :label="tSrc('7D 额度')">
            <div class="cell-line">
              <n-tag size="tiny" :bordered="false" :type="pctType(u.secondary.usedPercent ?? 0)">{{ tSrc("已用") }}{{ u.secondary.usedPercent ?? 0 }}%</n-tag>
              <n-tag size="tiny" :bordered="false">{{ durationText(u.secondary.windowSec) }}</n-tag>
              <n-tooltip placement="top">
                <template #trigger><span class="dim">{{ resetText(u.secondary.resetAt) }}{{ tSrc("后重置") }}</span></template>
                <TipCard
                  :title="tSrc('7D 额度重置')"
                  :tags="[{ text: tSrc('已用 ') + (u.secondary.usedPercent ?? 0) + '%', type: 'info' }, { text: tSrc('窗口 ') + durationText(u.secondary.windowSec), type: 'default' }]"
                  :rows="[
                    { label: tSrc('重置'), value: fmtShort(u.secondary.resetAt), strong: true },
                    { label: tSrc('时区'), value: tzName(), dim: true },
                    { label: tSrc('距现在'), value: resetText(u.secondary.resetAt), strong: true }
                  ]"
                />
              </n-tooltip>
            </div>
          </n-descriptions-item>
          <n-descriptions-item :label="tSrc('额度')">
            <n-tag size="tiny" :bordered="false" :type="credits.type">{{ credits.text }}</n-tag>
            <span v-if="u.credits.overageLimitReached" class="dim" style="margin-left: 6px">{{ tSrc('已触达超额上限') }}</span>
          </n-descriptions-item>
          <n-descriptions-item :label="tSrc('调用开关')">
            {{ u.allowed === false ? tSrc("不可调用") : tSrc("可调用") }}
            <span class="dim">· {{ u.limitReached ? tSrc("已达限流上限") : tSrc("未触达限流") }}</span>
            <span v-if="u.rateLimitReachedType" class="dim">（{{ u.rateLimitReachedType }}）</span>
          </n-descriptions-item>
          <n-descriptions-item :label="tSrc('消费控制')">
            {{ u.spendControl.reached ? tSrc("已触达消费上限") : tSrc("未触达") }}
            <span v-if="u.spendControl.individualLimit !== null" class="dim">{{ tSrc("· 个人上限") }}{{ u.spendControl.individualLimit }}</span>
          </n-descriptions-item>
          <n-descriptions-item :label="tSrc('限流重置券')">{{ u.resetCredits.availableCount ?? 0 }}{{ tSrc(" 张可用") }}<span class="dim">{{ tSrc("· 本账号可用") }}{{ u.resetCredits.applicableAvailableCount ?? 0 }}</span>
          </n-descriptions-item>
          <n-descriptions-item :label="tSrc('模型可用性')">
            <n-space v-if="u.models.length" :size="4">
              <n-tag
                v-for="m in u.models"
                :key="m.name"
                size="tiny"
                :bordered="false"
                :type="m.available ? 'success' : 'default'"
              >{{ m.name }} · {{ m.available ? tSrc("可用") : tSrc("不可用") }}</n-tag>
            </n-space>
            <span v-else class="dim">{{ tSrc('未上报') }}</span>
          </n-descriptions-item>
          <n-descriptions-item :label="tSrc('额度更新时间')">{{ fmtTime(account.usageCheckedAt) }}</n-descriptions-item>
        </n-descriptions>
      </template>
      <n-alert v-else type="info" :bordered="false" style="margin-top: 12px">{{ tSrc("还没有用量数据，点下面的「刷新额度」拉一次。") }}</n-alert>

      <n-collapse v-if="account.usageRaw" style="margin-top: 12px">
        <n-collapse-item :title="tSrc('上游原始响应')" name="raw">
          <pre class="mono pre-block">{{ account.usageRaw }}</pre>
        </n-collapse-item>
      </n-collapse>

      <div v-if="account.usageError" class="dim" style="margin-top: 10px">{{ tSrc("上次错误：") }}{{ account.usageError }}</div>
    </template>

    <template #footer>
      <div style="display: flex; justify-content: flex-end; gap: 8px">
        <n-button v-if="account" size="small" :loading="busyUsage" @click="onRefreshUsage(account.id)">{{ tSrc('刷新额度') }}</n-button>
        <n-button size="small" type="primary" @click="onClose()">{{ tSrc('关闭') }}</n-button>
      </div>
    </template>
  </n-modal>
</template>
