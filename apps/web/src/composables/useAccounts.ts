import { computed, onMounted, ref } from "vue";
import { call, type AccountRow, type ProbeRow } from "../api.ts";
import { useBusy } from "../busy.ts";
import { ask, errText, toast } from "../ui.ts";

/**
 * 号池数据与行内操作：列表、探活结果、刷新额度、恢复/删除。
 * 只做数据与副作用，不碰任何视图标记。
 */
export function useAccounts() {
  const rows = ref<AccountRow[]>([]);
  const probes = ref<Record<number, ProbeRow>>({});
  const loading = ref(true);
  const busy = useBusy();

  const activeCount = computed(() => rows.value.filter((r) => r.status === "active").length);

  async function load(quiet = false): Promise<void> {
    try {
      const d = await call<{ accounts: AccountRow[]; probes: ProbeRow[] }>("accounts");
      rows.value = d.accounts ?? [];
      probes.value = Object.fromEntries((d.probes ?? []).map((p) => [p.accountId, p]));
    } catch (e) {
      if (!quiet) toast.error(errText(e));
    } finally {
      loading.value = false;
    }
  }

  /** 行内通用动作（改权重 / 恢复 / 删除） */
  async function action(key: string, body: Record<string, unknown>, okText: string): Promise<void> {
    await busy.run(key, async () => {
      try {
        await call("account.update", body);
        toast.success(okText);
        await load(true);
      } catch (e) {
        toast.error(errText(e));
      }
    });
  }

  async function refreshUsage(id?: number): Promise<void> {
    const key = id ? "usage:" + id : "usage.all";
    await busy.run(key, async () => {
      try {
        const r = await call<{ refreshed: number }>("account.usage", id ? { id } : {});
        toast.success("已刷新 " + (r.refreshed ?? 0) + " 个账号的额度");
        await load(true);
      } catch (e) {
        toast.error(errText(e));
      }
    });
  }

  async function revive(row: AccountRow): Promise<void> {
    await action("revive:" + row.id, { id: row.id, action: "revive" }, "已恢复 #" + row.id);
  }

  async function remove(row: AccountRow): Promise<void> {
    const ok = await ask({
      title: "删除账号 #" + row.id,
      body: "会尽力吊销该账号的登录令牌，同时清掉它的模型快照。确定删除？",
      ok: "删除"
    });
    if (ok) await action("delete:" + row.id, { id: row.id, action: "delete" }, "已删除 #" + row.id);
  }

  onMounted(() => void load());

  return { rows, probes, loading, busy, activeCount, load, busyKeys: busy, action, refreshUsage, revive, remove };
}
