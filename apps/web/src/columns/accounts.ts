import { h } from "vue";
import { NButton, NDropdown, NProgress, NSpace, NTag, type DataTableColumns } from "naive-ui";
import { oneLine, tip, tipPanel } from "../components/ui/tooltip.ts";
import type { AccountRow, ProbeRow } from "../api.ts";
import { AUTH_MODE, STATUS, creditsText, durationText, fmtShort, planText, resetText, tzName } from "../labels.ts";

/**
 * 号池表格列：每格只占一行（长内容进 tooltip），
 * 破坏性操作收进「⋯」下拉，避免操作列堆 5 个按钮。
 */
export interface AccountColumnHandlers {
  isBusy: (key: string) => boolean;
  onDetail: (row: AccountRow) => void;
  onProbe: (row: AccountRow) => void;
  onUsage: (row: AccountRow) => void;
  onRevive: (row: AccountRow) => void;
  onRemove: (row: AccountRow) => void;
  probes: () => Record<number, ProbeRow>;
  /** 容器够宽就平铺全部操作，不够才收进「⋯」 */
  wide: () => boolean;
}

/**
 * 额度窗口：一行里直接给出「进度条 + 已用% + 还有多久重置」，
 * 不用悬停也能看到"下次什么时候重置"；tooltip 只补绝对时间（本地时区）。
 */
interface UsageWindowLike { usedPercent: number | null; windowSec: number | null; resetAt: number | null }
function windowCell(win: UsageWindowLike | undefined, label: string) {
  if (!win || win.usedPercent === null) return h("span", { class: "dim" }, "—");
  const used = win.usedPercent ?? 0;
  const status = used >= 95 ? "error" : used >= 80 ? "warning" : "success";
  const line = oneLine(
    h(NProgress, {
      type: "line", percentage: Math.min(100, used), height: 6, showIndicator: false, status,
      style: "width: 38px; margin: 0"
    }),
    h("span", { class: "dim", style: "font-size: 11px" }, (Math.round(used * 10) / 10) + "%"),
    h("span", { style: "font-size: 11px; color: #8b93a7" }, "· " + resetText(win.resetAt))
  );
  return tip(() => line, () =>
    tipPanel({
      title: label,
      tags: [
        { text: "已用 " + (Math.round(used * 10) / 10) + "%", type: used >= 95 ? "error" : used >= 80 ? "warning" : "success" },
        { text: "窗口 " + durationText(win.windowSec), type: "info" }
      ],
      rows: [
        { label: "重置", value: fmtShort(win.resetAt), strong: true },
        { label: "时区", value: tzName(), dim: true },
        { label: "距现在", value: resetText(win.resetAt), strong: true }
      ]
    })
  );
}

export function accountColumns(h2: AccountColumnHandlers): DataTableColumns<AccountRow> {
  return [
    { title: "#", key: "id", width: 46, fixed: "left" },
    {
      title: "账号",
      key: "name",
      minWidth: 150,
      render: (row) =>
        tip(
          () =>
            oneLine(
              h("span", { style: "font-weight: 500" }, row.name || row.email || "未命名"),
              h(NTag, { size: "tiny", bordered: false, style: "opacity:.8" },
                { default: () => AUTH_MODE[row.authMode] ?? row.authMode })
            ),
          () =>
            tipPanel({
              title: row.name || "账号",
              tags: [{ text: AUTH_MODE[row.authMode] ?? row.authMode, type: "info" }, { text: planText(row.planType), type: "default" }],
              rows: [
                { label: "邮箱", value: row.email || "—", strong: true },
                { label: "标识", value: row.accountId || "—", dim: true }
              ]
            })
        )
    },
    { title: "套餐", key: "planType", width: 72, render: (r) => planText(r.planType) },
    {
      title: "状态",
      key: "status",
      width: 88,
      render: (row) => {
        const s = STATUS[row.status] ?? { text: row.status, type: "default" as const };
        const tag = h(NTag, { size: "small", bordered: false, type: s.type }, { default: () => s.text });
        if (!row.disabledReason) return tag;
        return tip(() => tag, () =>
          tipPanel({
            title: "账号状态",
            tags: [{ text: s.text, type: s.type }],
            rows: [{ label: "原因", value: row.disabledReason ?? "—" }]
          })
        );
      }
    },
    { title: "5H 额度", key: "primary", width: 126, render: (r) => windowCell(r.usage?.primary, "5H 额度") },
    { title: "7D 额度", key: "secondary", width: 126, render: (r) => windowCell(r.usage?.secondary, "7D 额度") },
    {
      title: "额度",
      key: "credits",
      width: 84,
      render: (r) => {
        const c = creditsText(r.usage, r.creditsBalance);
        const tag = h(NTag, { size: "small", bordered: false, type: c.type }, { default: () => c.text });
        return tip(() => tag, () =>
          tipPanel({
            title: "额度",
            tags: [
              { text: c.text, type: c.type },
              { text: r.usage?.allowed === false ? "不可调用" : "可调用", type: r.usage?.allowed === false ? "error" : "success" }
            ],
            rows: [
              { label: "套餐", value: planText(r.planType), strong: true },
              { label: "超额", value: r.usage?.credits.overageLimitReached ? "已触达上限" : "未触达", dim: !r.usage?.credits.overageLimitReached }
            ]
          })
        );
      }
    },
    {
      title: "探活",
      key: "probe",
      width: 92,
      render: (row) => {
        const p = h2.probes()[row.id];
        if (!p) return h("span", { class: "dim" }, "未测");
        const tag = h(NTag, { size: "small", bordered: false, type: p.ok ? (p.degraded ? "warning" : "success") : "error" },
          { default: () => (p.ok ? p.latencyMs + "ms" : "失败") });
        const same = p.servedModel === p.model;
        return tip(() => tag, () =>
          tipPanel({
            title: "最近一次探活",
            tags: [
              { text: p.ok ? "通过" : "失败", type: p.ok ? "success" : "error" },
              { text: p.model ?? "未指定模型", type: "info" }
            ],
            rows: p.ok
              ? [
                  { label: "总耗时", value: p.latencyMs + " 毫秒", strong: true },
                  { label: "首字", value: p.ttftMs !== undefined ? p.ttftMs + " 毫秒" : "—", dim: true },
                  { label: "自报模型", value: p.servedModel ?? "未上报", strong: !same, dim: same }
                ]
              : [{ label: "原因", value: p.message }],
            note: p.ok && !same ? "上游自报模型与请求不一致，注意掺水" : undefined
          })
        );
      }
    },
    {
      title: "操作",
      key: "ops",
      /* 宽度跟着内容走：空间够就 300px 摊开，不够才 210px 折叠 */
      width: h2.wide() ? 300 : 210,
      fixed: "right",
      render: (row) => {
        const primary = [
          h(NButton, { size: "tiny", onClick: () => h2.onDetail(row) }, { default: () => "详情" }),
          h(NButton, { size: "tiny", onClick: () => h2.onProbe(row) }, { default: () => "模型/探活" }),
          h(NButton, { size: "tiny", loading: h2.isBusy("usage:" + row.id), onClick: () => h2.onUsage(row) }, { default: () => "刷新额度" })
        ];
        /* 空间够：恢复/删除也直接摆出来（都带独立 loading / 二次确认） */
        if (h2.wide()) {
          return h(NSpace, { size: 4, wrap: false }, {
            default: () => [
              ...primary,
              h(NButton, { size: "tiny", quaternary: true, loading: h2.isBusy("revive:" + row.id), onClick: () => h2.onRevive(row) }, { default: () => "恢复" }),
              h(NButton, { size: "tiny", type: "error", ghost: true, loading: h2.isBusy("delete:" + row.id), onClick: () => h2.onRemove(row) }, { default: () => "删除" })
            ]
          });
        }
        return h(NSpace, { size: 4, wrap: false }, {
          default: () => [
            ...primary,
            h(NDropdown, {
              trigger: "click",
              options: [
                { label: "恢复账号", key: "revive" },
                { label: "删除账号", key: "remove", props: { style: "color:#e88080" } }
              ],
              onSelect: (key: string) => (key === "revive" ? h2.onRevive(row) : h2.onRemove(row))
            }, { default: () => h(NButton, { size: "tiny", quaternary: true }, { default: () => "⋯" }) })
          ]
        });
      }
    }
  ];
}
