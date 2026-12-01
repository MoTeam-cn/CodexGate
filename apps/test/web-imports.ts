import fs from "node:fs";
import path from "node:path";

/**
 * 前端「用了但没导入」的静态检查。
 *
 * vite/esbuild 只做转译，不查未定义标识符 —— 少 import 一个函数照样构建通过，
 * 直到浏览器 ReferenceError 才暴露（columns/accounts.ts 漏 import resetText 就是这么炸的）。
 * 这里用纯正则把「模块导出表」和「文件里实际用到的名字」对一遍，不依赖子进程。
 */
const MODULES = [
  "labels.ts", "api.ts", "busy.ts", "ui.ts", "useMedia.ts",
  "composables/useNetActivity.ts", "components/ui/tooltip.ts"
];

function listFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(p, out);
    else if (/\.(ts|vue)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** 收集某个模块导出的名字 */
function exportsOf(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  const src = fs.readFileSync(file, "utf8");
  const names = new Set<string>();
  for (const m of src.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s+const\s+([A-Za-z0-9_]+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s+class\s+([A-Za-z0-9_]+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s+interface\s+([A-Za-z0-9_]+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s+type\s+([A-Za-z0-9_]+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (name && /^[A-Za-z0-9_]+$/.test(name)) names.add(name);
    }
  }
  return [...names];
}

/** 把 import 语句解析成 name → 来源模块 */
function importsOf(src: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of src.matchAll(/import\s+(?:type\s+)?\{([^}]+)\}\s*from\s*"([^"]+)"/g)) {
    const from = m[2];
    /* 只关心本地模块：@/xxx 或相对路径 */
    if (!from.startsWith(".") && !from.startsWith("@/")) continue;
    for (const part of m[1].split(",")) {
      const t = part.trim();
      if (!t) continue;
      const seg = t.split(/\s+as\s+/).map((x) => x.trim());
      map.set(seg[1] ?? seg[0], from);
    }
  }
  return map;
}

export function checkWebImports(webSrc: string): { problems: string[]; checked: number } {
  const exportTable = new Map<string, string[]>();
  for (const rel of MODULES) exportTable.set(rel, exportsOf(path.join(webSrc, rel)));

  const problems: string[] = [];
  const files = listFiles(webSrc).filter((f) => !/dist|node_modules/.test(f));
  for (const file of files) {
    const raw = fs.readFileSync(file, "utf8");
    const src = raw.includes("<script") ? (raw.match(/<script[^>]*>([\s\S]*?)<\/script>/) ?? ["", ""])[1] ?? "" : raw;
    if (!src.trim()) continue;
    const imported = importsOf(src);
    const localNames = new Set<string>();
    for (const m of src.matchAll(/(?:const|let|var|function|class|interface|type|enum)\s+([A-Za-z0-9_]+)/g)) localNames.add(m[1]);
    for (const m of src.matchAll(/(?:const|let|var)\s*\{([^}]+)\}/g)) {
      for (const part of m[1].split(",")) {
        const seg = part.trim().split(":");
        const n = (seg[1] ?? seg[0]).trim();
        if (n) localNames.add(n);
      }
    }

    /* 去掉 import 行与字符串字面量，避免把 "models.refresh" 这类字面量当成标识符使用 */
    const code = src
      .replace(/^\s*import[^;]*;?$/gm, "")
      /* 去掉注释：注释里提到某个导出名不算"使用" */
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1")
      .replace(/"[^"\n]*"/g, '""')
      .replace(/'[^'\n]*'/g, "''")
      .replace(/`[^`]*`/g, "``");
    for (const [base, exports] of exportTable) {
      for (const name of exports) {
        if (localNames.has(name)) continue;
        const used = new RegExp("(^|[^.\\w])" + name + "\\s*[(.,)\\]}]").test(code);
        if (!used) continue;
        if (imported.has(name)) continue;
        problems.push(path.relative(webSrc, file) + " 使用了 " + name + "（来自 " + base + "）但没有 import");
      }
    }
  }
  return { problems: [...new Set(problems)], checked: files.length };
}
