import { computed, onMounted, ref } from "vue";
import { call, type AccountRow, type ProbeRow } from "@/api.ts";
import { useBusy } from "@/busy.ts";
import { ask, errText, toast } from "@/ui.ts";
import { t, tSrc } from "@/i18n/index.ts";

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
        toast.success(t("account.usageRefreshed", { n: r.refreshed ?? 0 }));
        await load(true);
      } catch (e) {
        toast.error(errText(e));
      }
    });
  }

  async function revive(row: AccountRow): Promise<void> {
    await action("revive:" + row.id, { id: row.id, action: "revive" }, t("account.revived"));
  }

  /**
   * 手动刷新令牌。
   * 平时由服务端巡检自动做，这个按钮是我现在就想要新令牌（比如刚在别处撤销了会话）。
   */
  async function refreshToken(row: AccountRow): Promise<void> {
    await busy.run("token:" + row.id, async () => {
      try {
        await call("account.refresh", { id: row.id });
        toast.success(t("account.token.refreshed"));
        await load(true);
      } catch (e) {
        toast.error(errText(e));
      }
    });
  }

  async function remove(row: AccountRow): Promise<void> {
    const ok = await ask({
      title: t("account.removeTitle", { id: row.id }),
      body: t("account.removeBody"),
      ok: t("common.delete")
    });
    if (ok) await action("delete:" + row.id, { id: row.id, action: "delete" }, t("account.removed"));
  }

  onMounted(() => void load());

  return { rows, probes, loading, busy, activeCount, load, busyKeys: busy, action, refreshUsage, refreshToken, revive, remove };
}
