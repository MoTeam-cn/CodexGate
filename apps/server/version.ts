import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 版本号只有一个来源：apps/package.json。
 * 打包进镜像后路径同样成立（package.json 被 COPY 到 /app）。
 */
function readVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(path.resolve(here, "../package.json"), "utf8"));
    return String(pkg.version ?? "0.0.0");
  } catch {
    return "0.0.0";
  }
}

export const VERSION = readVersion();
