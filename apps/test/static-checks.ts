import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 静态检查：源码里不该出现的抄袭痕迹 / 语法地雷（erasable syntax） */
export async function renderStaticChecks(ok: (c: boolean, label: string) => void, eq: (a: unknown, b: unknown, label: string) => void): Promise<void> {
  console.log("\n[static] 源码静态检查");
  const srcDir = path.join(ROOT, "server");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ts")) files.push(p);
    }
  };
  walk(srcDir);
  ok(files.length >= 20, "源码文件数 >= 20（实际 " + files.length + "）");
  ok(fs.existsSync(path.join(ROOT, "web", "index.html")), "Vue 前端存在（web/index.html）");

  let enumHits = 0;
  let namespaceHits = 0;
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    if (/^\s*(export )?enum\s/m.test(text)) enumHits++;
    if (/^\s*namespace\s/m.test(text)) namespaceHits++;
  }
  eq(enumHits, 0, "没有 enum（erasableSyntaxOnly）");
  eq(namespaceHits, 0, "没有 namespace");

  /* 路由已经拆成插件，检查要覆盖整个 http/ 目录 */
  const httpDir = path.join(ROOT, "server", "http");
  const httpFiles: string[] = [];
  const walkHttp = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walkHttp(p);
      else if (e.name.endsWith(".ts")) httpFiles.push(p);
    }
  };
  walkHttp(httpDir);
  const gateway = httpFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");
  ok(gateway.includes("/v1/responses"), "路由包含 /v1/responses");
  ok(gateway.includes("/v1/images/generations"), "路由包含生图");
  ok(gateway.includes("/v1/models"), "路由包含 /v1/models");
  ok(gateway.includes("/panel"), "路由包含面板");
  ok(gateway.includes("hijack"), "SSE 路由走 hijack 保逐字节透传");
  ok(gateway.includes('from "fastify"'), "服务端基于 Fastify 5");
  ok(httpFiles.some((f) => f.split(path.sep).join("/").endsWith("plugins/v1.ts")), "路由以 Fastify 插件组织（plugins/v1.ts）");
  ok(gateway.includes("@fastify/static"), "面板托管用 @fastify/static");
  ok(fs.readFileSync(path.join(ROOT, "server", "http", "raw.ts"), "utf8").includes("reply.hijack()"), "raw() 助手集中处理 hijack");

  /**
   * 滚动条归属：naive-ui 的 Scrollbar 是"原生滚动条隐藏 + 自己画导轨"，
   * 一旦用 ::-webkit-scrollbar 给 .n-scrollbar-container / .n-data-table-base-table-body
   * 再挂一条原生滚动条，同一个容器上就有两条（范围还不一致）——
   * 表格底部"两条横条、其中一条滑不到最右"就是这么来的。这条断言防止再犯。
   */
  const styleDir = path.join(ROOT, "web", "src", "styles");
  const naiveScrollbarHits: string[] = [];
  for (const name of fs.readdirSync(styleDir).filter((n) => n.endsWith(".css"))) {
    /* 注释里提到这些类名不算违规，先把注释剥掉再扫 */
    const text = fs.readFileSync(path.join(styleDir, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const line of text.split("\n")) {
      if (/n-scrollbar-container|data-table-base-table-body/.test(line) && /::-webkit-scrollbar|scrollbar-width|scrollbar-color/.test(line)) {
        naiveScrollbarHits.push(name + ": " + line.trim());
      }
    }
  }
  eq(naiveScrollbarHits.length, 0, "没给 naive 的滚动容器再挂原生滚动条" + (naiveScrollbarHits.length ? "：" + naiveScrollbarHits[0] : ""));
  /**
   * 引入路径：JS/TS/Vue 里一律用别名，不许出现相对路径。
   *   服务端 / 测试：#server/*、#test/*（package.json 的 imports 字段）
   *   前端：@/*（vite alias，tsconfig 里也有 paths）
   * 只有 CSS 的 @import 保持相对（CSS 没有别名机制）。
   */
  const importDirs = [
    path.join(ROOT, "server"),
    path.join(ROOT, "test"),
    path.join(ROOT, "web", "src")
  ];
  const relImports: string[] = [];
  const walkImports = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const q = path.join(d, e.name);
      if (e.isDirectory()) { if (!/^(node_modules|dist)$/.test(e.name)) walkImports(q); continue; }
      if (!/\.(ts|vue|mjs|js)$/.test(e.name)) continue;
      const text = fs.readFileSync(q, "utf8");
      text.split("\n").forEach((line, idx) => {
        if (/(?:from|import)\s*\(?\s*["']\.\.?\//.test(line)) {
          relImports.push(path.relative(ROOT, q).replace(/\\/g, "/") + ":" + (idx + 1) + " " + line.trim().slice(0, 60));
        }
      });
    }
  };
  importDirs.forEach(walkImports);
  eq(relImports.length, 0, "没有相对引入（一律 @/ 或 #server/ #test/）" + (relImports.length ? "：" + relImports.slice(0, 3).join(" / ") : ""));

  const baseCss = fs.readFileSync(path.join(styleDir, "base.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  ok(!/n-data-table-base-table-(header|body)/.test(baseCss), "没在 DataTable 内部结构上打补丁（滚动条交给 naive）");
}
