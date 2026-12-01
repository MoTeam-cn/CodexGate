import fs from "node:fs";
import path from "node:path";
import fp from "fastify-plugin";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";

export interface PanelStaticOptions {
  /** 面板挂载路径（不含结尾斜杠），例如 /panel */
  panelPath: string;
  /** 构建产物目录（apps/web/dist） */
  distDir: string;
  /** 未构建时的回退页（server/panel/panel.html） */
  fallbackHtml: string;
}

/**
 * 面板托管：挂在 `panelPath` 下（默认 /panel），**不占用根域**。
 *
 *   GET /panel      → 302 → /panel/（补斜杠，相对资源才能解析）
 *   GET /panel/     → index.html（前端哈希路由 #/xxx）
 *   GET /panel/assets/* → 静态文件（immutable）
 *   其它路径        → 404（**绝不拿首页兜底**）
 */
export default fp<PanelStaticOptions>(async function panelStaticPlugin(f: FastifyInstance, opts: PanelStaticOptions) {
  const base = opts.panelPath;
  const built = fs.existsSync(path.join(opts.distDir, "index.html"));

  f.get(base, async (_request, reply) => reply.code(302).header("location", base + "/").send());

  if (!built) {
    f.get(base + "/", async (_request, reply) => {
      if (!fs.existsSync(opts.fallbackHtml)) {
        return reply.code(500).type("text/plain; charset=utf-8").send("面板未构建：在 apps/web 里 npm install && npm run build");
      }
      return reply.type("text/html; charset=utf-8").header("cache-control", "no-store").send(fs.readFileSync(opts.fallbackHtml));
    });
    return;
  }

  await f.register(fastifyStatic, {
    root: opts.distDir,
    prefix: base + "/",
    wildcard: false,
    index: false,
    cacheControl: false
  });

  f.get(base + "/", async (_request, reply) => reply.header("cache-control", "no-store").sendFile("index.html"));

  /* 只有真实存在的文件才直出；其余一律 404（哈希路由不需要服务端回退） */
  f.get(base + "/*", async (request, reply) => {
    const rel = String((request.params as Record<string, string>)["*"] ?? "").replace(/\.\./g, "").replace(/^\/+/, "");
    if (rel) {
      const candidate = path.resolve(opts.distDir, rel);
      const inside = candidate === opts.distDir || candidate.startsWith(opts.distDir + path.sep);
      if (inside && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const ext = path.extname(candidate).toLowerCase();
        const cache = ext === ".html" ? "no-store" : "public, max-age=31536000, immutable";
        return reply.header("cache-control", cache).sendFile(rel);
      }
    }
    return reply.code(404).type("application/json; charset=utf-8").send({
      error: { message: "面板里没有这个资源：" + request.url, type: "invalid_request_error", code: "not_found" }
    });
  });
}, { name: "cgw-panel-static" });
