import { tSrc } from "../i18n/index.ts";
import { computed, ref } from "vue";
import { models as modelsApi, type AccountRow, type ModelInfo, type ProbeRow } from "@/api.ts";
import { useBusy } from "@/busy.ts";
import { errText, toast } from "@/ui.ts";

/**
 * 模型与探活弹窗的状态机：模型列表来自该账号实时拉取，
 * 每个模型独立加载态（probe:<account>:<model>），互不影响。
 */
export function useProbe(onRefresh: () => Promise<void> | void) {
  const open = ref(false);
  const account = ref<AccountRow | null>(null);
  const models = ref<ModelInfo[]>([]);
  const selected = ref<string | null>(null);
  const result = ref<ProbeRow | null>(null);
  const fetchedAt = ref(0);
  const source = ref("");
  const tookMs = ref(0);
  const keyword = ref("");
  const expanded = ref(false);
  const busy = useBusy();

  const startedAt = ref(0);
  const tick = ref(0);
  let tickTimer: number | null = null;

  const elapsed = computed(() => (startedAt.value ? Math.max(0, ((tick.value || Date.now()) - startedAt.value) / 1000) : 0));
  const loadingModels = computed(() => busy.is("models:" + (account.value?.id ?? 0)));

  function startTick(): void {
    startedAt.value = Date.now();
    tick.value = Date.now();
    /* 用 globalThis 而不是 window：浏览器里就是 window，Node 里也能跑（便于单测） */
    if (tickTimer === null) tickTimer = globalThis.setInterval(() => { tick.value = Date.now(); }, 200);
  }
  function stopTick(): void {
    if (tickTimer !== null) { globalThis.clearInterval(tickTimer); tickTimer = null; }
  }

  /** 搜索过滤 + 默认只露前 6 个，避免一屏几十行看不清 */
  const filtered = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    if (!kw) return models.value;
    return models.value.filter((m) => m.slug.toLowerCase().includes(kw));
  });
  const visible = computed(() => (expanded.value ? filtered.value : filtered.value.slice(0, 6)));
  const hiddenCount = computed(() => Math.max(0, filtered.value.length - visible.value.length));

  function isProbing(slug: string): boolean {
    return busy.is("probe:" + (account.value?.id ?? 0) + ":" + slug);
  }
  const anyProbing = computed(() => models.value.some((m) => isProbing(m.slug)));

  async function loadModels(force = false): Promise<void> {
    const acc = account.value;
    if (!acc) return;
    await busy.run("models:" + acc.id, async () => {
      try {
        if (force) {
          startTick();
          const r = await modelsApi.refresh(acc.id);
          stopTick();
          models.value = r.models.models;
          fetchedAt.value = r.models.fetchedAt;
          source.value = r.models.source;
          tookMs.value = r.tookMs ?? 0;
          if (!r.ok) toast.warn(r.message);
          else if ((r.tookMs ?? 0) > 3000) toast.info(tSrc("上游 /models 用了 ") + ((r.tookMs ?? 0) / 1000).toFixed(1) + tSrc(" 秒（代理或上游慢）"));
        } else {
          const r = await modelsApi.list(acc.id);
          models.value = r.models;
          fetchedAt.value = r.fetchedAt;
          source.value = r.source;
        }
        if (!models.value.length) {
          toast.warn(tSrc("这个账号还没拉到模型列表，点『刷新模型』从上游取一次"));
          return;
        }
        if (!models.value.some((m) => m.slug === selected.value)) {
          const preferred = models.value.find((m) => /codex/i.test(m.slug)) ?? models.value[0];
          selected.value = preferred.slug;
        }
      } catch (e) {
        stopTick();
        toast.error(errText(e));
      }
    });
  }

  async function openFor(row: AccountRow, last?: ProbeRow): Promise<void> {
    account.value = row;
    open.value = true;
    result.value = last ?? null;
    selected.value = last?.model ?? null;
    keyword.value = "";
    expanded.value = false;
    await loadModels(models.value.length === 0);
  }

  async function test(slug?: string): Promise<void> {
    const acc = account.value;
    if (!acc) return;
    const target = slug ?? selected.value;
    if (!target) { toast.warn(tSrc("先选一个模型")); return; }
    selected.value = target;
    await busy.run("probe:" + acc.id + ":" + target, async () => {
      try {
        const r = await modelsApi.probe(acc.id, target);
        result.value = r;
        if (r.ok) toast.success(target + tSrc(" 通过，") + r.latencyMs + tSrc(" 毫秒") + (r.degraded ? tSrc("（偏慢）") : ""));
        else toast.error(r.message);
        await onRefresh();
      } catch (e) {
        toast.error(errText(e));
      }
    });
  }

  function close(): void {
    open.value = false;
    stopTick();
  }

  return {
    open, account, models, selected, result, fetchedAt, source, tookMs,
    keyword, expanded, elapsed, loadingModels, anyProbing,
    filtered, visible, hiddenCount, isProbing,
    openFor, loadModels, test, close
  };
}
