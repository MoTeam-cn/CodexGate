/** 历史 reasoning item：与账号/组织绑定的加密思考链 */
export function hasReasoningItems(body: any): boolean {
  const input = Array.isArray(body?.input) ? body.input : [];
  return input.some((it: any) => it && it.type === "reasoning");
}

/** 换号时剔除非当前账号铸造的 reasoning —— 只删 reasoning 项，工具调用/结果保持原样 */
export function stripReasoningItems(body: any): { removed: number } {
  const input = body?.input;
  if (!Array.isArray(input)) return { removed: 0 };
  const before = input.length;
  body.input = input.filter((it: any) => !(it && it.type === "reasoning"));
  return { removed: before - body.input.length };
}

/** 估算 input 的 token 规模（粗粒度，用于上下文超限的提前拦截） */
export function estimateInputTokens(body: any): number {
  const input = body?.input;
  if (!Array.isArray(input)) return 0;
  let chars = 0;
  let cjk = 0;
  const walk = (v: any): void => {
    if (typeof v === "string") {
      for (const ch of v) {
        if (ch.codePointAt(0)! >= 0x2e80) cjk++;
        else chars++;
      }
      return;
    }
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (v && typeof v === "object") { for (const x of Object.values(v)) walk(x); }
  };
  walk(input);
  return cjk + Math.ceil(chars / 4);
}
