import { tSrc } from "./i18n/index.ts";
/**
 * 表格横向滚动宽度 = 各列宽度之和。
 *
 * 写死数字的老毛病：加一列之后 scroll-x 没跟着变，
 * 结果 n-data-table 内容比 scroll-x 宽 —— 右侧固定列挡住内容，
 * 而且永远滑不到最右边（外层再冒一条滚动条就是两个横条）。
 */
export function tableScrollX(cols: Array<{ width?: number | string; minWidth?: number | string }>, min = 720): number {
  const sum = cols.reduce((acc, c) => {
    const w = Number(c.width ?? 0);
    const mw = Number(c.minWidth ?? 0);
    if (w > 0) return acc + w;
    return acc + (mw > 0 ? mw : 120) + 20;
  }, 0);
  return Math.max(min, Math.round(sum));
}
