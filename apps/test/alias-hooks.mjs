/**
 * Node 侧的 "@/xxx" 解析钩子。
 *
 * 前端源码统一用 @/ 指向 web/src（vite 的 alias），但 Node 直接跑测试时没有打包器，
 * 这里用 loader hook 把 @/ 映射到 web/src，测试才能 import 前端模块。
 */
import { pathToFileURL } from "node:url";
import path from "node:path";

const SRC = pathToFileURL(path.resolve(import.meta.dirname, "../web/src") + path.sep).href;

export function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    return nextResolve(new URL(specifier.slice(2), SRC).href, context);
  }
  return nextResolve(specifier, context);
}
