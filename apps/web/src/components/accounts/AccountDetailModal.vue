<script setup lang="ts">
import { NAlert, NButton, NCollapse, NCollapseItem, NDescriptions, NDescriptionsItem, NModal, NSpace, NTag, NTooltip } from "naive-ui";
import { computed } from "vue";
import { fmtTime, type AccountRow } from "../../api";
import { AUTH_MODE, STATUS, creditsText, durationText, fmtShort, planText, resetText, tzName } from "../../labels";
import { useIsMobile } from "../../useMedia";
import TipCard from "../ui/TipCard.vue";

/** 账号详情：额度窗口、调用开关、消费控制、重置券、模型可用性、原始响应 */
const props = defineProps<{
  account: AccountRow | null;
  show: boolean;
  busyUsage: boolean;
  onRefreshUsage: (id: number) => void;
  onClose: () => void;
}>();

const isMobile = useIsMobile();
const u = computed(() => props.account?.usage ?? null);
const status = computed(() => STATUS[props.account?.status ?? ""] ?? { text: props.account?.status ?? "—", type: "default" as const });
const credits = computed(() => creditsText(u.value, props.account?.creditsBalance));

function pctType(pct: number): "success" | "warning" | "error" {
  return pct >= 95 ? "error" : pct >= 80 ? "warning" : "success";
}
</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    title="账号详情"
    :style="{ maxWidth: '720px', width: '94vw' }"
    @update:show="(v: boolean) => { if (!v) onClose(); }"
  >
    <template v-if="account">
      <n-descriptions :column="isMobile ? 1 : 2" size="small" bordered label-placement="left">
        <n-descriptions-item label="账号">{{ account.name || "未命名" }} #{{ account.id }}</n-descriptions-item>
        <n-descriptions-item label="状态">
          <n-tag size="small" :bordered="false" :type="status.type">{{ status.text }}</n-tag>
        </n-descriptions-item>
        <n-descriptions-item label="邮箱">{{ u?.email ?? account.email ?? "—" }}</n-descriptions-item>
        <n-descriptions-item label="套餐">{{ planText(u?.planType ?? account.planType) }}</n-descriptions-item>
        <n-descriptions-item label="登录方式">{{ AUTH_MODE[account.authMode] ?? account.authMode }}</n-descriptions-item>
        <n-descriptions-item label="账号标识">
          <span class="mono" style="font-size: 11px">{{ u?.accountId ?? account.accountId ?? "—" }}</span>
        </n-descriptions-item>
      </n-descriptions>

      <template v-if="u">
        <div class="dim" style="margin: 14px 0 6px; font-weight: 600">额度</div>
        <n-descriptions :column="1" size="small" bordered label-placement="left">
          <n-descriptions-item label="5H 额度">
            <div class="cell-line">
              <n-tag size="tiny" :bordered="false" :type="pctType(u.primary.usedPercent ?? 0)">已用 {{ u.primary.usedPercent ?? 0 }}%</n-tag>
              <n-tag size="tiny" :bordered="false">{{ durationText(u.primary.windowSec) }}</n-tag>
              <n-tooltip placement="top">
                <template #trigger><span class="dim">{{ resetText(u.primary.resetAt) }}后重置</span></template>
                <TipCard
                  title="5H 额度重置"
                  :tags="[{ text: '已用 ' + (u.primary.usedPercent ?? 0) + '%', type: 'info' }, { text: '窗口 ' + durationText(u.primary.windowSec), type: 'default' }]"
                  :rows="[
                    { label: '重置', value: fmtShort(u.primary.resetAt), strong: true },
                    { label: '时区', value: tzName(), dim: true },
                    { label: '距现在', value: resetText(u.primary.resetAt), strong: true }
                  ]"
                />
              </n-tooltip>
            </div>
          </n-descriptions-item>
          <n-descriptions-item label="7D 额度">
            <div class="cell-line">
              <n-tag size="tiny" :bordered="false" :type="pctType(u.secondary.usedPercent ?? 0)">已用 {{ u.secondary.usedPercent ?? 0 }}%</n-tag>
              <n-tag size="tiny" :bordered="false">{{ durationText(u.secondary.windowSec) }}</n-tag>
              <n-tooltip placement="top">
                <template #trigger><span class="dim">{{ resetText(u.secondary.resetAt) }}后重置</span></template>
                <TipCard
                  title="7D 额度重置"
                  :tags="[{ text: '已用 ' + (u.secondary.usedPercent ?? 0) + '%', type: 'info' }, { text: '窗口 ' + durationText(u.secondary.windowSec), type: 'default' }]"
                  :rows="[
                    { label: '重置', value: fmtShort(u.secondary.resetAt), strong: true },
                    { label: '时区', value: tzName(), dim: true },
                    { label: '距现在', value: resetText(u.secondary.resetAt), strong: true }
                  ]"
                />
              </n-tooltip>
            </div>
          </n-descriptions-item>
          <n-descriptions-item label="额度">
            <n-tag size="tiny" :bordered="false" :type="credits.type">{{ credits.text }}</n-tag>
            <span v-if="u.credits.overageLimitReached" class="dim" style="margin-left: 6px">已触达超额上限</span>
          </n-descriptions-item>
          <n-descriptions-item label="调用开关">
            {{ u.allowed === false ? "不可调用" : "可调用" }}
            <span class="dim">· {{ u.limitReached ? "已达限流上限" : "未触达限流" }}</span>
            <span v-if="u.rateLimitReachedType" class="dim">（{{ u.rateLimitReachedType }}）</span>
          </n-descriptions-item>
          <n-descriptions-item label="消费控制">
            {{ u.spendControl.reached ? "已触达消费上限" : "未触达" }}
            <span v-if="u.spendControl.individualLimit !== null" class="dim">· 个人上限 {{ u.spendControl.individualLimit }}</span>
          </n-descriptions-item>
          <n-descriptions-item label="限流重置券">
            可用 {{ u.resetCredits.availableCount ?? 0 }} 张
            <span class="dim">· 本账号可用 {{ u.resetCredits.applicableAvailableCount ?? 0 }} 张</span>
          </n-descriptions-item>
          <n-descriptions-item label="模型可用性">
            <n-space v-if="u.models.length" :size="4">
              <n-tag
                v-for="m in u.models"
                :key="m.name"
                size="tiny"
                :bordered="false"
                :type="m.available ? 'success' : 'default'"
              >{{ m.name }} · {{ m.available ? "可用" : "不可用" }}</n-tag>
            </n-space>
            <span v-else class="dim">未上报</span>
          </n-descriptions-item>
          <n-descriptions-item label="额度更新时间">{{ fmtTime(account.usageCheckedAt) }}</n-descriptions-item>
        </n-descriptions>
      </template>
      <n-alert v-else type="info" :bordered="false" style="margin-top: 12px">
        还没有用量数据，点下面的「刷新额度」拉一次。
      </n-alert>

      <n-collapse v-if="account.usageRaw" style="margin-top: 12px">
        <n-collapse-item title="上游原始响应" name="raw">
          <pre class="mono pre-block">{{ account.usageRaw }}</pre>
        </n-collapse-item>
      </n-collapse>

      <div v-if="account.usageError" class="dim" style="margin-top: 10px">上次错误：{{ account.usageError }}</div>
    </template>

    <template #footer>
      <div style="display: flex; justify-content: flex-end; gap: 8px">
        <n-button v-if="account" size="small" :loading="busyUsage" @click="onRefreshUsage(account.id)">刷新额度</n-button>
        <n-button size="small" type="primary" @click="onClose()">关闭</n-button>
      </div>
    </template>
  </n-modal>
</template>
