/**
 * Node 侧的 "@/xxx" 解析钩子。
 *
 * 前端源码统一用 @/ 指向 web/src（vite 的 alias），但 Node 直接跑测试时没有打包器，
 * 这里把 @/ 映射过去，并且补上省略的扩展名（vite 能省，Node 不能）。
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SRC = path.resolve(import.meta.dirname, "../web/src");

function pick(abs) {
  const candidates = [abs, abs + ".ts", abs + ".vue", path.join(abs, "index.ts")];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return abs;
}

export function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    const abs = pick(path.resolve(SRC, specifier.slice(2)));
    return nextResolve(pathToFileURL(abs).href, context);
  }
  return nextResolve(specifier, context);
}
