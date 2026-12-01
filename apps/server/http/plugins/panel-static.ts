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
 * 面板托管（挂在站点根路径，配合前端哈希路由：`/#/accounts`）：
 *   有 dist → @fastify/static（HTML 不缓存，静态资源 immutable）+ SPA 回退
 *   无 dist → 回退到内置单页
 *   /panel 旧地址 302 到 /，老书签不会失效
 */
export default fp<PanelStaticOptions>(async function panelStaticPlugin(f: FastifyInstance, opts: PanelStaticOptions) {
  const built = fs.existsSync(path.join(opts.distDir, "index.html"));

  f.get("/panel", async (_request, reply) => reply.code(302).header("location", "/").send());
  f.get("/panel/*", async (request, reply) => {
    const star = String((request.params as Record<string, string>)["*"] ?? "");
    return reply.code(302).header("location", "/" + (star ? "#/" + star.replace(/^\/+/, "") : "")).send();
  });

  if (!built) {
    f.get("/", async (_request, reply) => {
      if (!fs.existsSync(opts.fallbackHtml)) {
        return reply.code(500).type("text/plain; charset=utf-8").send("面板未构建：在 apps/web 里 npm install && npm run build");
      }
      return reply.type("text/html; charset=utf-8").header("cache-control", "no-store").send(fs.readFileSync(opts.fallbackHtml));
    });
    return;
  }

  await f.register(fastifyStatic, {
    root: opts.distDir,
    prefix: "/",
    wildcard: false,
    index: false,
    cacheControl: false
  });

  const sendIndex = (reply: any) => reply.header("cache-control", "no-store").sendFile("index.html");

  f.get("/", async (_request, reply) => sendIndex(reply));

  /* 站内路径：实体文件直出，其余交给前端（哈希路由本来不需要回退，但保留直链能力） */
  f.get("/*", async (request, reply) => {
    const rel = String((request.params as Record<string, string>)["*"] ?? "").replace(/\.\./g, "").replace(/^\/+/, "");
    /* /v1 与 /api 的未知路径不要伪装成首页 */
    if (/^(v1|api)(\/|$)/.test(rel)) {
      return reply.code(404).type("application/json; charset=utf-8").send({ error: { message: "not found: " + request.url, type: "invalid_request_error", code: "not_found" } });
    }
    if (rel) {
      const candidate = path.resolve(opts.distDir, rel);
      const inside = candidate === opts.distDir || candidate.startsWith(opts.distDir + path.sep);
      if (inside && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const ext = path.extname(candidate).toLowerCase();
        const cache = ext === ".html" ? "no-store" : "public, max-age=31536000, immutable";
        return reply.header("cache-control", cache).sendFile(rel);
      }
    }
    return sendIndex(reply);
  });
}, { name: "cgw-panel-static" });
