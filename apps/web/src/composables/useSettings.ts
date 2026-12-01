import { tSrc } from "../i18n/index.ts";
import { computed, onMounted, reactive, ref } from "vue";
import { call, image, net, taskStatus, type ImageProbeResult, type NetTestResult, type SettingsPayload } from "@/api.ts";
import { useBusy } from "@/busy.ts";
import { ask, errText, notify, toast } from "@/ui.ts";

/** 设置页状态：热生效字段、脏值追踪、保存、连通性自检 */
export function useSettings() {
  const data = ref<SettingsPayload | null>(null);
  const hot = reactive<Record<string, any>>({});
  const dirty = ref<Record<string, boolean>>({});
  const saving = ref(false);
  const busy = useBusy();
  const testResult = ref<NetTestResult | null>(null);
  const imageTest = ref<ImageProbeResult | null>(null);

  const dirtyCount = computed(() => Object.keys(dirty.value).filter((k) => dirty.value[k]).length);
  const egressBad = computed(() => !!data.value?.egressBlocked);

  async function load(): Promise<void> {
    try {
      const d = await call<SettingsPayload>("settings");
      data.value = d;
      Object.assign(hot, d.hot);
      dirty.value = {};
    } catch (e) {
      toast.error(errText(e));
    }
  }

  function touch(key: string): void {
    dirty.value = { ...dirty.value, [key]: true };
  }

  function reset(): void {
    if (!data.value) return;
    Object.assign(hot, data.value.hot);
    dirty.value = {};
    toast.info(tSrc("已还原为当前生效值"));
  }

  /** 保存：代理变更前二次确认（切错了下一个请求就失败） */
  async function save(): Promise<void> {
    const keys = Object.keys(dirty.value).filter((k) => dirty.value[k]);
    if (!keys.length) { toast.info(tSrc("没有改动")); return; }

    const proxyChanged =
      keys.includes("upstreamProxy") &&
      String(hot.upstreamProxy ?? "") !== String(data.value?.hot.upstreamProxy ?? "");

    if (proxyChanged) {
      const next = String(hot.upstreamProxy ?? "").trim();
      const ok = await ask({
        title: tSrc("确认切换出站代理？"),
        body: tSrc("新代理：") + (next || tSrc("直连（清空代理）")) +
          "\n\n切换后所有新请求立刻走新出口，正在跑的 SSE 会话仍用旧连接；" +
          tSrc("如果代理不通，下一次请求就会失败或多等超时。建议先「测试连通性」再保存。"),
        ok: tSrc("确认切换")
      });
      if (!ok) return;
    }

    saving.value = true;
    const failed: string[] = [];
    try {
      for (const k of keys) {
        try {
          await call("settings.set", { key: k, value: hot[k] });
        } catch (e) {
          failed.push(k + "：" + errText(e));
        }
      }
      if (failed.length) notify.bad(tSrc("部分设置保存失败"), failed.join("\n"));
      else toast.success(tSrc("已保存 ") + keys.length + tSrc(" 项（热生效）"));
      await load();
      if (proxyChanged) void testProxy(false);
    } finally {
      saving.value = false;
    }
  }

  /** 测试连通性：默认用当前草稿里的代理 */
  async function testProxy(useDraft = true): Promise<void> {
    busy.set("net.test", true);
    testResult.value = null;
    try {
      const r = await net.test(useDraft ? String(hot.upstreamProxy ?? "") : undefined);
      testResult.value = r;
      if (r.ok) toast.success(tSrc("连通性正常"));
      else toast.warn(r.verdict);
    } catch (e) {
      toast.error(errText(e));
    } finally {
      busy.set("net.test", false);
    }
  }

  async function runEgress(): Promise<void> {
    busy.set("net.egress", true);
    try {
      const r = await call<any>("settings.set", { key: "egress" });
      if (r.warnings?.length) notify.bad(tSrc("出口有告警"), r.warnings.join("；"));
      else notify.ok(tSrc("出口正常"), r.message ?? "ok");
      await load();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      busy.set("net.egress", false);
    }
  }

  /** 生图自检的进度（秒），0 表示没在跑 */
  const imageTestSeconds = ref(0);

  /**
   * 生图自检：起任务 → 每秒轮询 → 出结果。
   * 生图本身几十秒，同步等会被 CDN/反代按超时切断，所以后端返回 taskId，前端轮询。
   */
  async function testImage(): Promise<void> {
    await busy.run("image.test", async () => {
      imageTest.value = null;
      imageTestSeconds.value = 0;
      const tick = window.setInterval(() => { imageTestSeconds.value += 1; }, 1000);
      try {
        const started = await image.test(String(hot.imageModel ?? ""));
        /* 最多等 3 分钟：生图再慢也不该超过这个数，超了就是真卡住了 */
        const deadline = Date.now() + 180000;
        let task = await taskStatus<ImageProbeResult>(started.taskId);
        while (task.status === "running" && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1200));
          task = await taskStatus<ImageProbeResult>(started.taskId);
        }
        if (task.status === "running") {
          toast.warn(tSrc("生图自检超时（3 分钟），上游可能卡住了，稍后用「运行日志」看看"));
          return;
        }
        if (task.status === "error") {
          toast.error(tSrc("生图自检失败：") + (task.error ?? tSrc("未知错误")));
          return;
        }
        imageTest.value = task.result ?? null;
        if (imageTest.value?.ok) toast.success(tSrc("生图自检通过：") + imageTest.value.message);
        else toast.warn(tSrc("生图自检未通过：") + (imageTest.value?.message ?? tSrc("无结果")));
      } catch (e) {
        toast.error(errText(e));
      } finally {
        window.clearInterval(tick);
      }
    });
  }

  async function refreshModels(): Promise<void> {
    await busy.run("models.refresh", async () => {
      try {
        const r = await call<{ message: string; count: number; tookMs?: number }>("models.refresh", {});
        toast.success(tSrc("模型目录：") + r.message + (r.count ? "（" + r.count + tSrc(" 个）") : "") +
          (r.tookMs ? " · " + (r.tookMs / 1000).toFixed(1) + tSrc(" 秒") : ""));
      } catch (e) {
        toast.error(errText(e));
      }
    });
  }

  onMounted(load);

  return {
    data, hot, dirty, saving, busy, testResult, imageTest, imageTestSeconds, dirtyCount, egressBad,
    load, touch, reset, save, testProxy, runEgress, testImage, refreshModels
  };
}

/** 各枚举字段的候选值（中文label由 labels.ts 的 OPTION 映射） */
export const SELECT_OPTIONS: Record<string, string[]> = {
  guardMode: ["strict", "lenient", "off"],
  headerMode: ["canonical", "union", "off"],
  bodyNormalize: ["canonical", "off"],
  fingerprintMode: ["off", "device", "session", "full"],
  reasoningConflict: ["strict", "strip", "off"],
  telemetryInspect: ["block", "strip", "log", "off"],
  contextGuard: ["block", "log", "off"],
  modelAuditMode: ["log", "block", "off"],
  modelValidation: ["strict", "off"],
  ipCheckMode: ["off", "warn", "block"]
};
