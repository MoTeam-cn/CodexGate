import { h, type VNodeChild } from "vue";
import { NTag, NTooltip } from "naive-ui";

/**
 * 表格/列表里通用的小工具：
 * - tip()：给任意 trigger 套一个 tooltip（渲染函数里用）
 * - lines()：多行文本，换行显示在 tooltip 里
 */
export function tip(trigger: () => VNodeChild, content: () => VNodeChild | string, maxWidth = 320) {
  return h(NTooltip, { placement: "top", style: "max-width: " + maxWidth + "px" }, {
    trigger,
    default: () => (typeof content === "string" ? content : content())
  });
}

export function lines(...rows: Array<string | null | undefined>): VNodeChild {
  return h("div", { style: "white-space: pre-line; line-height: 1.6" }, rows.filter(Boolean).join("\n"));
}

/** 单行容器：超长省略，配 tooltip 展示全文 */
export function oneLine(...children: VNodeChild[]) {
  return h("div", { class: "cell-line" }, children);
}

export interface TipTagSpec {
  text: string;
  type?: "default" | "info" | "success" | "warning" | "error";
}

export interface TipRowSpec {
  label?: string;
  value: string;
  /** 值用白色加粗（关键信息） */
  strong?: boolean;
  /** 值用灰色（次要信息） */
  dim?: boolean;
}

export interface TipPanelSpec {
  /** 顶部小标题，例如「7D 额度」 */
  title?: string;
  /** 一排标签，例如 已用 0% / 窗口 7 天 */
  tags?: TipTagSpec[];
  /** 键值行，例如 重置 → 12-08 00:44（Asia/Shanghai） */
  rows?: TipRowSpec[];
  /** 底部灰色备注 */
  note?: string;
}

/**
 * 结构化的 tooltip 内容：标题 + 一排标签 + 键值行。
 * 纯文本多行最难读，这里用颜色分层（标签带色、值加粗、次要信息灰）。
 */
export function tipPanel(spec: TipPanelSpec): VNodeChild {
  const children: VNodeChild[] = [];
  if (spec.title) children.push(h("div", { class: "tip-title" }, spec.title));
  if (spec.tags?.length) {
    children.push(
      h("div", { class: "tip-tags" },
        spec.tags.map((t, i) =>
          h(NTag, { key: i, size: "tiny", bordered: false, type: t.type ?? "default" }, { default: () => t.text })
        )
      )
    );
  }
  for (const [i, row] of (spec.rows ?? []).entries()) {
    children.push(
      h("div", { key: "r" + i, class: "tip-row" }, [
        row.label ? h("span", { class: "tip-label" }, row.label) : null,
        h("span", {
          class: ["tip-value", row.strong ? "is-strong" : "", row.dim ? "is-dim" : ""].filter(Boolean).join(" ")
        }, row.value)
      ])
    );
  }
  if (spec.note) children.push(h("div", { class: "tip-note" }, spec.note));
  return h("div", { class: "tip-card" }, children);
}
