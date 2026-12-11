import type { Config } from "#server/types.ts";

/**
 * 自用模式（SELF_USE_MODE）下，错误信息里才附上"去面板改哪个配置"这类内部指引。
 *
 * 对外的网关不该把 `streamPolicy` / `updateApiBase` 这些变量名教给调用方 ——
 * 那既是信息泄露，也是"这不是真 Codex"的破绽。默认关，自己用就打开。
 */
export function detailFor(cfg: Config, verbose: string, plain: string): string {
  return cfg.selfUseMode ? verbose : plain;
}

/** 自用模式才追加的括号补充说明 */
export function hintFor(cfg: Config, hint: string): string {
  return cfg.selfUseMode ? "（" + hint + "）" : "";
}
