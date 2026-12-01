<script setup lang="ts">
import { tableScrollX } from "@/table.ts";
import { h, onMounted, ref } from "vue";
import {
  NAlert, NButton, NCard, NCheckbox, NDataTable, NEmpty, NForm, NFormItem, NInput, NModal,
  NSelect, NSpace, NSpin, NTag, type DataTableColumns, type FormInst
} from "naive-ui";
import { useBusy } from "@/busy";
import { call, fmtTime, models as modelsApi, type KeyRow, type ModelInfo } from "@/api";
import { oneLine, tip, tipPanel } from "@/components/ui/tooltip.ts";
import { useIsMobile } from "@/useMedia";
import { ask, copyText, errText, toast } from "@/ui";
import { useI18n, tSrc } from "@/i18n/index.ts";

/** 网关开放的接口（和 key.protocols 取值一一对应） */
const PROTOCOLS = ["responses", "chat", "images", "models", "usage"] as const;

function protocolLabel(p: string): string {
  if (p === "responses") return "Responses";
  if (p === "chat") return "Chat";
  if (p === "images") return "Images";
  if (p === "models") return "Models";
  if (p === "usage") return "Usage";
  return p;
}

/** 勾选框是数组项：true 就加，false 就去掉 */
/** 正在编辑接口白名单的 Key（null = 弹窗关闭） */
const editing = ref<KeyRow | null>(null);
const editingProtocols = ref<string[]>([]);

function openProtocols(row: KeyRow): void {
  editing.value = row;
  editingProtocols.value = [...(row.protocols ?? [])];
}

async function saveProtocols(): Promise<void> {
  const row = editing.value;
  if (!row) return;
  await busy.run("key.protocols", async () => {
    try {
      await call("key.update", { id: row.id, protocols: editingProtocols.value });
      toast.success(t("settings.saved"));
      editing.value = null;
      await load(true);
    } catch (e) {
      toast.error(errText(e));
    }
  });
}

function toggleProtocol(list: string[], p: string, on: boolean): void {
  const idx = list.indexOf(p);
  if (on && idx < 0) list.push(p);
  if (!on && idx >= 0) list.splice(idx, 1);
}

const isMobile = useIsMobile();
const { t } = useI18n();
const rows = ref<KeyRow[]>([]);
const poolModels = ref<ModelInfo[]>([]);
const loading = ref(true);
const busy = useBusy();
const formRef = ref<FormInst | null>(null);
const showKeyModal = ref(false);
const newKey = ref("");

const form = ref({
  name: "default",
  /** 白名单：从号池支持的模型里多选，留空 = 全部 */
  modelAllow: [] as string[],
  /** 接口白名单：留空 = 全部接口都允许 */
  protocols: [] as string[],
  useCodexFingerprint: true,
  rpm: 0,
  dailyTokens: 0
});

const rules = {
  name: { required: true, message: tSrc("给 Key 起个名字"), trigger: ["blur", "input"] }
};

/** 可选项来自号池并集（也就是 /v1/models 会返回的那些） */
const modelOptions = ref<Array<{ label: string; value: string }>>([]);

async function loadModels(force = false): Promise<void> {
  await busy.run("key.models", async () => {
    try {
      const d = force ? (await modelsApi.refresh()).models : await modelsApi.list();
      poolModels.value = d.models;
      modelOptions.value = d.models.map((m) => ({
        label: m.slug + (m.contextWindow ? "（" + Math.round(m.contextWindow / 1000) + "k）" : ""),
        value: m.slug
      }));
    } catch (e) {
      toast.error(errText(e));
    }
  });
}

async function load(quiet = false): Promise<void> {
  try {
    const d = await call<{ keys: KeyRow[] }>("keys");
    rows.value = d.keys;
  } catch (e) {
    if (!quiet) toast.error(errText(e));
  } finally {
    loading.value = false;
  }
}

async function create(): Promise<void> {
  try {
    await formRef.value?.validate();
  } catch {
    toast.warn(tSrc("名称不能为空"));
    return;
  }
  await busy.run("key.save", async () => {
    try {
      const r = await call<{ key: string; id: number }>("key.create", {
        name: form.value.name,
        useCodexFingerprint: form.value.useCodexFingerprint,
        modelAllow: form.value.modelAllow,
        protocols: form.value.protocols,
        rpm: form.value.rpm,
        dailyTokens: form.value.dailyTokens
      });
      newKey.value = r.key;
      showKeyModal.value = true;
      await load(true);
    } catch (e) {
      toast.error(errText(e));
    }
  });
}

async function update(id: number, action: string, okText: string): Promise<void> {
  try {
    await call("key.update", { id, action });
    toast.success(okText);
    await load(true);
  } catch (e) {
    toast.error(errText(e));
  }
}

async function remove(row: KeyRow): Promise<void> {
  const ok = await ask({ title: tSrc("删除 Key #") + row.id, body: tSrc("使用该 Key 的客户端会立刻失效，确定？"), ok: tSrc("删除") });
  if (ok) await update(row.id, "delete", tSrc("已删除 #") + row.id);
}

const columns: DataTableColumns<KeyRow> = [
  { title: "#", key: "id", width: 52 },
  { title: tSrc("名称"), key: "name", minWidth: 110 },
  { title: tSrc("前缀"), key: "prefix", width: 132, render: (r) => h("span", { class: "mono" }, r.prefix + "…") },
  {
    title: tSrc("状态"), key: "enabled", width: 76,
    render: (r) => h(NTag, { size: "small", bordered: false, type: r.enabled ? "success" : "error" },
      { default: () => (r.enabled ? tSrc("启用") : tSrc("停用")) })
  },
  { title: tSrc("指纹守卫"), key: "useCodexFingerprint", width: 92, render: (r) => (r.useCodexFingerprint ? tSrc("强制校验") : tSrc("仅补齐")) },
  {
    title: tSrc("思考链冲突"), key: "reasoningConflict", width: 118,
    render: (r) => (r.reasoningConflict === "strict" ? tSrc("严格（不换号）") : r.reasoningConflict === "strip" ? tSrc("剔除历史") : r.reasoningConflict === "off" ? tSrc("关闭") : tSrc("跟随全局"))
  },
  {
    title: tSrc("模型白名单"), key: "modelAllow", minWidth: 170,
    render: (r) => {
      const list = r.modelAllow ?? [];
      if (!list.length) return h("span", { class: "dim" }, tSrc("全部模型"));
      const line = oneLine(
        ...list.slice(0, 2).map((m) => h(NTag, { size: "tiny", bordered: false }, { default: () => m })),
        list.length > 2 ? h(NTag, { size: "tiny", bordered: false, type: "info" }, { default: () => "+" + (list.length - 2) }) : null
      );
      return tip(() => line, () =>
        tipPanel({
          title: tSrc("模型白名单（") + list.length + tSrc(" 个）"),
          tags: list.slice(0, 6).map((m) => ({ text: m, type: "info" as const })),
          note: list.length > 6 ? tSrc("另有 ") + (list.length - 6) + tSrc(" 个未展开") : undefined
        })
      );
    }
  },
  {
    title: tSrc("接口白名单"), key: "protocols", minWidth: 150,
    render: (r) => {
      const list = r.protocols ?? [];
      if (!list.length) return h("span", { class: "dim" }, tSrc("全部接口"));
      return oneLine(...list.map((p) => h(NTag, { size: "tiny", bordered: false, type: "info" }, { default: () => protocolLabel(p) })));
    }
  },
  { title: tSrc("限速"), key: "rpm", width: 84, render: (r) => (r.rpm ? r.rpm + "/min" : "-") },
  { title: tSrc("最近使用"), key: "lastUsedAt", width: 150, render: (r) => fmtTime(r.lastUsedAt) },
  {
    title: tSrc("操作"), key: "ops", width: 230,
    render: (r) => h(NSpace, { size: 4, wrap: false }, {
      default: () => [
        h(NButton, { size: "tiny", quaternary: true, onClick: () => openProtocols(r) }, { default: () => t("keys.editProtocols") }),
        h(NButton, { size: "tiny", onClick: () => update(r.id, r.enabled ? "disable" : "enable", r.enabled ? tSrc("已停用") : tSrc("已启用")) },
          { default: () => (r.enabled ? tSrc("停用") : tSrc("启用")) }),
        h(NButton, { size: "tiny", type: "error", ghost: true, onClick: () => remove(r) }, { default: () => tSrc("删除") })
      ]
    })
  }
];
const scrollX = tableScrollX(columns as any);


onMounted(() => { void load(); void loadModels(); });
</script>


<template>
  <div class="page">
    <n-card size="small" :title="tSrc('签发新 Key')">
      <n-form ref="formRef" :model="form" :rules="rules" label-placement="top" :show-feedback="false">
        <n-space vertical :size="10">
          <n-form-item :label="tSrc('名称')" path="name">
            <n-input v-model:value="form.name" :placeholder="tSrc('例如 claude-code / laptop')" />
          </n-form-item>

          <n-form-item :label="tSrc('模型白名单（可多选，留空 = 全部模型）')">
            <n-space vertical :size="6" style="width: 100%">
              <n-select
                v-model:value="form.modelAllow"
                :options="modelOptions"
                multiple
                filterable
                tag
                clearable
                :loading="busy.is('key.models')"
                :placeholder="tSrc('从号池支持的模型里选，也可以直接输入自定义名')"
                :max-tag-count="isMobile ? 2 : 4"
              />
              <n-alert v-if="!poolModels.length && !busy.is('key.models')" type="warning" :bordered="false">
                号池里还没有模型可选：先去「号池」登录一个账号，再点「同步模型」。
                现在也可以直接输入模型名（会当作白名单项）。
              </n-alert>
              <div class="row" style="justify-content: space-between">
                <span class="dim" style="font-size: 12px">
                  选项来自号池并集（就是 <code>/v1/models</code> 返回的 {{ poolModels.length }} 个模型）
                </span>
                <span class="row" style="gap: 6px">
                  <n-button size="tiny" quaternary :loading="busy.is('key.models')" @click="loadModels(true)">{{ tSrc('同步模型') }}</n-button>
                  <n-button size="tiny" quaternary :disabled="!modelOptions.length" @click="form.modelAllow = modelOptions.map((m) => m.value)">{{ tSrc('全选') }}</n-button>
                  <n-button size="tiny" quaternary :disabled="!form.modelAllow.length" @click="form.modelAllow = []">{{ tSrc('清空') }}</n-button>
                </span>
              </div>
            </n-space>
          </n-form-item>

          <n-form-item :label="t('keys.protocols')">
            <n-space vertical :size="4" style="width: 100%">
              <n-space :size="12" style="flex-wrap: wrap">
                <n-checkbox
                  v-for="p in PROTOCOLS" :key="p"
                  :checked="form.protocols.includes(p)"
                  @update:checked="(on: boolean) => toggleProtocol(form.protocols, p, on)"
                >{{ protocolLabel(p) }}</n-checkbox>
              </n-space>
              <span class="dim" style="font-size: 12px">{{ t("keys.protocolsHint") }}</span>
            </n-space>
          </n-form-item>

          <n-checkbox v-model:checked="form.useCodexFingerprint">
            强制 Codex 指纹守卫（第三方客户端请关掉）
          </n-checkbox>
          <n-space>
            <n-button type="primary" :loading="busy.is('key.save')" @click="create">{{ tSrc('签发') }}</n-button>
            <span class="dim" style="font-size: 12px">{{ tSrc('密钥只会显示一次，记得立刻复制。') }}</span>
          </n-space>
        </n-space>
      </n-form>
    </n-card>

    <n-card size="small">
      <template #header>{{ tSrc('已有 Key') }}</template>
      <template #header-extra>
        <n-button size="tiny" quaternary @click="load()">{{ tSrc('刷新') }}</n-button>
      </template>

      <n-spin v-if="loading" style="display: block; margin: 30px auto" />
      <n-empty v-else-if="!rows.length" :description="tSrc('还没有 Key，上面签发一个')" style="padding: 26px 0" />

      <template v-else>
        <n-data-table
          v-if="!isMobile"
            :columns="columns"
            :data="rows"
            :bordered="false"
            size="small"
            :row-key="(r: KeyRow) => r.id"
            :scroll-x="scrollX"
          />
        <n-space v-else vertical :size="10">
          <n-card v-for="r in rows" :key="r.id" size="small" embedded>
            <div class="row" style="justify-content: space-between">
              <strong>{{ r.name }} <span class="dim mono">#{{ r.id }}</span></strong>
              <n-tag size="small" :bordered="false" :type="r.enabled ? 'success' : 'error'">{{ r.enabled ? tSrc("启用") : tSrc("停用") }}</n-tag>
            </div>
            <div class="dim mono" style="font-size: 11px; margin-top: 4px">{{ r.prefix }}…</div>
            <div class="cell-line" style="margin-top: 6px">
              <n-tag v-if="!r.modelAllow?.length" size="tiny" :bordered="false">{{ tSrc('全部模型') }}</n-tag>
              <n-tag v-for="m in r.modelAllow?.slice(0, 2) ?? []" :key="m" size="tiny" :bordered="false">{{ m }}</n-tag>
              <n-tag v-if="(r.modelAllow?.length ?? 0) > 2" size="tiny" :bordered="false" type="info">
                +{{ (r.modelAllow?.length ?? 0) - 2 }}
              </n-tag>
            </div>
            <div class="dim" style="font-size: 11px; margin-top: 4px">
              {{ r.useCodexFingerprint ? tSrc("强制指纹") : tSrc("仅补齐") }} · 最近 {{ fmtTime(r.lastUsedAt) }}
            </div>
            <n-space style="margin-top: 8px" :size="6">
              <n-button size="tiny" @click="update(r.id, r.enabled ? 'disable' : 'enable', r.enabled ? tSrc('已停用') : tSrc('已启用'))">
                {{ r.enabled ? tSrc("停用") : tSrc("启用") }}
              </n-button>
              <n-button size="tiny" type="error" ghost @click="remove(r)">{{ tSrc('删除') }}</n-button>
            </n-space>
          </n-card>
        </n-space>
      </template>
    </n-card>

    <n-modal
      v-model:show="showKeyModal"
      preset="card"
      :title="tSrc('新 Key 已生成')"
      :style="{ maxWidth: '560px', width: '94vw' }"
    >
      <n-alert type="warning" :bordered="false">{{ tSrc('这串密钥只显示这一次，关掉就再也看不到了。') }}</n-alert>
      <pre class="mono pre-block" style="margin-top: 10px">{{ newKey }}</pre>
      <template #footer>
        <div style="display: flex; justify-content: flex-end; gap: 8px">
          <n-button size="small" @click="copyText(newKey)">{{ tSrc('复制') }}</n-button>
          <n-button size="small" type="primary" @click="showKeyModal = false">{{ tSrc('我已保存') }}</n-button>
        </div>
      </template>
    </n-modal>
  </div>
</template>
