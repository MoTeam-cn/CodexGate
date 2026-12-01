import { h } from "vue";
import { NButton, NDropdown, NProgress, NSpace, NTag, type DataTableColumns } from "naive-ui";
import { oneLine, tip, tipPanel } from "@/components/ui/tooltip.ts";
import type { AccountRow, ProbeRow } from "@/api.ts";
import { tokenStateOf } from "@/labels.ts";
import { authModeOf, creditsText, durationText, fmtShort, planText, resetText, statusOf, tzName } from "@/labels.ts";
import { t, tSrc } from "@/i18n/index.ts";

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
  onRefreshToken: (row: AccountRow) => void;
  probes: () => Record<number, ProbeRow>;
  /** 容器够宽就平铺全部操作，不够才收进「⋯」 */
  wide: () => boolean;
}

interface UsageWindowLike { usedPercent: number | null; windowSec: number | null; resetAt: number | null }

/** 额度窗口：进度条 + 已用% + 还有多久重置，tooltip 只补绝对时间 */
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
        { text: t("text.used") + " " + (Math.round(used * 10) / 10) + "%", type: used >= 95 ? "error" : used >= 80 ? "warning" : "success" },
        { text: t("text.window") + " " + durationText(win.windowSec), type: "info" }
      ],
      rows: [
        { label: t("text.reset"), value: fmtShort(win.resetAt), strong: true },
        { label: t("text.tz"), value: tzName(), dim: true },
        { label: t("text.now"), value: resetText(win.resetAt), strong: true }
      ]
    })
  );
}

/**
 * 令牌格：一眼看出 access_token 还能用多久。
 * 服务端会在过期前自动刷新，这一列存在的意义是能看见它确实在刷。
 */
function tokenCell(row: AccountRow) {
  const info = row.token;
  if (!info) return h("span", { class: "dim" }, "—");
  const s = tokenStateOf(info.state);
  const tag = h(NTag, { size: "small", bordered: false, type: s.type }, { default: () => s.text });

  const rows: Array<{ label: string; value: string; strong?: boolean; dim?: boolean }> = [];
  if (info.expiresAt) {
    rows.push({ label: t("account.token.expiresAt"), value: fmtShort(info.expiresAt) + " (" + tzName() + ")", strong: true });
    rows.push({ label: t("text.now"), value: resetText(info.expiresAt), strong: true });
  }
  rows.push({ label: t("account.token.lastRefresh"), value: info.lastRefresh ? fmtShort(info.lastRefresh) : t("time.never"), dim: true });
  rows.push({
    label: t("account.token.refreshable"),
    value: info.refreshable ? t("common.yes") : t("account.token.notRefreshable"),
    dim: !info.refreshable
  });

  return tip(() => tag, () =>
    tipPanel({
      title: t("account.token.title"),
      tags: [{ text: s.text, type: s.type }],
      rows,
      note: info.refreshable ? t("account.token.autoHint", { sec: 300 }) : undefined
    })
  );
}

export function accountColumns(h2: AccountColumnHandlers): DataTableColumns<AccountRow> {
  return [
    { title: t("account.col.id"), key: "id", width: 46, fixed: "left" },
    {
      title: t("account.col.name"),
      key: "name",
      minWidth: 150,
      render: (row) =>
        tip(
          () =>
            oneLine(
              h("span", { style: "font-weight: 500" }, row.name || row.email || t("account.unnamed")),
              h(NTag, { size: "tiny", bordered: false, style: "opacity:.8" }, { default: () => authModeOf(row.authMode) })
            ),
          () =>
            tipPanel({
              title: row.name || t("account.col.name"),
              tags: [{ text: authModeOf(row.authMode), type: "info" }, { text: planText(row.planType), type: "default" }],
              rows: [
                { label: t("account.email"), value: row.email || "—", strong: true },
                { label: t("account.identifier"), value: row.accountId || "—", dim: true }
              ]
            })
        )
    },
    { title: t("account.col.plan"), key: "planType", width: 76, render: (r) => planText(r.planType) },
    {
      title: t("account.col.status"),
      key: "status",
      width: 88,
      render: (row) => {
        const s = statusOf(row.status);
        const tag = h(NTag, { size: "small", bordered: false, type: s.type }, { default: () => s.text });
        if (!row.disabledReason) return tag;
        return tip(() => tag, () =>
          tipPanel({
            title: t("account.statusTitle"),
            tags: [{ text: s.text, type: s.type }],
            rows: [{ label: t("account.reason"), value: row.disabledReason ?? "—" }]
          })
        );
      }
    },
    { title: t("account.col.primary"), key: "primary", width: 126, render: (r) => windowCell(r.usage?.primary, t("account.col.primary")) },
    { title: t("account.col.secondary"), key: "secondary", width: 126, render: (r) => windowCell(r.usage?.secondary, t("account.col.secondary")) },
    {
      title: t("account.col.credits"),
      key: "credits",
      width: 84,
      render: (r) => {
        const c = creditsText(r.usage, r.creditsBalance);
        const tag = h(NTag, { size: "small", bordered: false, type: c.type }, { default: () => c.text });
        return tip(() => tag, () =>
          tipPanel({
            title: t("account.col.credits"),
            tags: [
              { text: c.text, type: c.type },
              { text: r.usage?.allowed === false ? t("account.token.expired") : t("common.yes"), type: r.usage?.allowed === false ? "error" : "success" }
            ],
            rows: [{ label: t("account.col.plan"), value: planText(r.planType), strong: true }]
          })
        );
      }
    },
    { title: t("account.col.token"), key: "token", width: 96, render: (r) => tokenCell(r) },
    {
      title: t("account.col.probe"),
      key: "probe",
      width: 92,
      render: (row) => {
        const p = h2.probes()[row.id];
        if (!p) return h("span", { class: "dim" }, t("probe.notTested"));
        const tag = h(NTag, { size: "small", bordered: false, type: p.ok ? (p.degraded ? "warning" : "success") : "error" },
          { default: () => (p.ok ? p.latencyMs + "ms" : t("probe.failed")) });
        const same = p.servedModel === p.model;
        return tip(() => tag, () =>
          tipPanel({
            title: t("probe.last"),
            tags: [
              { text: p.ok ? t("probe.pass") : t("probe.failed"), type: p.ok ? "success" : "error" },
              { text: p.model ?? t("probe.noModel"), type: "info" }
            ],
            rows: p.ok
              ? [
                  { label: t("text.total"), value: t("unit.ms", { v: p.latencyMs }), strong: true },
                  { label: t("text.ttft"), value: p.ttftMs !== undefined ? t("unit.ms", { v: p.ttftMs }) : "—", dim: true },
                  { label: t("text.served"), value: p.servedModel ?? t("probe.notReported"), strong: !same, dim: same }
                ]
              : [{ label: t("account.reason"), value: p.message }],
            note: p.ok && !same ? t("probe.diluted") : undefined
          })
        );
      }
    },
    {
      title: t("account.col.ops"),
      key: "ops",
      /* 宽度跟着内容走：空间够就 360px 摊开，不够才 210px 折叠 */
      width: h2.wide() ? 360 : 210,
      fixed: "right",
      render: (row) => {
        const primary = [
          h(NButton, { size: "tiny", onClick: () => h2.onDetail(row) }, { default: () => t("account.action.detail") }),
          h(NButton, { size: "tiny", onClick: () => h2.onProbe(row) }, { default: () => t("account.action.probe") }),
          h(NButton, { size: "tiny", loading: h2.isBusy("usage:" + row.id), onClick: () => h2.onUsage(row) }, { default: () => t("account.action.usage") })
        ];
        if (h2.wide()) {
          return h(NSpace, { size: 4, wrap: false }, {
            default: () => [
              ...primary,
              h(NButton, {
                size: "tiny", quaternary: true,
                disabled: !row.token?.refreshable || h2.isBusy("token:" + row.id),
                loading: h2.isBusy("token:" + row.id),
                onClick: () => h2.onRefreshToken(row)
              }, { default: () => t("account.action.refreshToken") }),
              h(NButton, { size: "tiny", quaternary: true, loading: h2.isBusy("revive:" + row.id), onClick: () => h2.onRevive(row) }, { default: () => t("account.action.revive") }),
              h(NButton, { size: "tiny", type: "error", ghost: true, loading: h2.isBusy("delete:" + row.id), onClick: () => h2.onRemove(row) }, { default: () => t("common.delete") })
            ]
          });
        }
        return h(NSpace, { size: 4, wrap: false }, {
          default: () => [
            ...primary,
            h(NDropdown, {
              trigger: "click",
              options: [
                { label: t("account.action.refreshToken"), key: "token", disabled: !row.token?.refreshable },
                { label: t("account.action.revive"), key: "revive" },
                { label: t("account.action.remove"), key: "remove", props: { style: "color:#e88080" } }
              ],
              onSelect: (key: string) => (key === "token" ? h2.onRefreshToken(row) : key === "revive" ? h2.onRevive(row) : h2.onRemove(row))
            }, { default: () => h(NButton, { size: "tiny", quaternary: true }, { default: () => "⋯" }) })
          ]
        });
      }
    }
  ];
}
