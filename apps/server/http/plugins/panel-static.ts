import fs from "node:fs";
import path from "node:path";
import fp from "fastify-plugin";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";

export interface PanelStaticOptions {
  /** 构建产物目录（apps/web/dist） */
  distDir: string;
  /** 未构建时的回退页（server/panel/panel.html） */
  fallbackHtml: string;
}

/**
 * 面板托管：
 *   有 dist → @fastify/static（HTML 不缓存，静态资源 immutable）+ SPA 深链回退
 *   无 dist → 回退到内置单页，保证"拷仓库就能跑"
 */
export default fp<PanelStaticOptions>(async function panelStaticPlugin(f: FastifyInstance, opts: PanelStaticOptions) {
  const built = fs.existsSync(path.join(opts.distDir, "index.html"));

  if (!built) {
    f.get("/panel", async (_request, reply) => {
      if (!fs.existsSync(opts.fallbackHtml)) {
        return reply.code(500).type("text/plain; charset=utf-8").send("面板未构建：在 apps/web 里 npm install && npm run build");
      }
      return reply.type("text/html; charset=utf-8").header("cache-control", "no-store").send(fs.readFileSync(opts.fallbackHtml));
    });
    f.get("/panel/*", async (_request, reply) => reply.code(404).type("text/plain").send("前端未构建，只有 /panel 可用"));
    return;
  }

  await f.register(fastifyStatic, {
    root: opts.distDir,
    prefix: "/panel/",
    wildcard: false,
    index: false,
    cacheControl: false,
    /* 注意：@fastify/static 的 setHeaders 第一个参数是 FastifyReply（不是 raw res），
       所以用 reply.header 而不是 res.setHeader */
    setHeaders: (reply: any, filePath: string) => {
      const ext = path.extname(filePath).toLowerCase();
      reply.header("cache-control", ext === ".html" ? "no-store" : "public, max-age=31536000, immutable");
    }
  });

  f.get("/panel", async (_request, reply) =>
    reply.header("cache-control", "no-store").sendFile("index.html"));

  /* 站点图标/logo 放在根路径，方便 <link rel=icon href="/logo.svg"> 直接引用 */
  for (const name of ["logo.svg", "logo-180.png"]) {
    f.get("/" + name, async (_request, reply) => {
      const file = path.join(opts.distDir, name);
      if (!fs.existsSync(file)) return reply.code(404).type("text/plain").send("not found");
      return reply
        .type(name.endsWith(".png") ? "image/png" : "image/svg+xml; charset=utf-8")
        .header("cache-control", "public, max-age=86400")
        .send(fs.readFileSync(file));
    });
  }

  /* 深链回退：实体文件存在就直出，否则交给 index.html（前端路由） */
  f.get("/panel/*", async (request, reply) => {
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
    return reply.header("cache-control", "no-store").sendFile("index.html");
  });
}, { name: "cgw-panel-static" });
