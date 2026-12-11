import fs from "node:fs";
import path from "node:path";
import fp from "fastify-plugin";
import fastifyStatic from "@fastify/static";
import { applyAssetHeaders, applyHtmlHeaders, isSecureRequest } from "#server/http/headers.ts";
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
      reply.raw.getHeader("content-type") ?? reply.type("text/html; charset=utf-8");
      applyHtmlHeaders(reply.raw);
      return reply.send(fs.readFileSync(opts.fallbackHtml));
    });
    return;
  }

  await f.register(fastifyStatic, {
    root: opts.distDir,
    prefix: base + "/",
    wildcard: false,
    index: false,
    cacheControl: false,
    /* wildcard:false 时 @fastify/static 会给每个文件单独注册路由，
       所以缓存头必须在这个钩子里设（路由处理器根本碰不到这些请求） */
    setHeaders: (reply: any, filePath: string) => {
      const rid = String(reply.request?.id ?? "");
      const secure = isSecureRequest(reply.request?.headers ?? {}, reply.request?.protocol);
      if (path.extname(filePath).toLowerCase() === ".html") applyHtmlHeaders(reply.raw, rid, secure);
      else {
        applyAssetHeaders(reply.raw, secure);
        if (rid && !reply.raw.getHeader("x-request-id")) reply.raw.setHeader("x-request-id", rid);
      }
    }
  });

  f.get(base + "/", async (request, reply) => {
    /* 面板 HTML 必须不缓存：index.html 引的是带 hash 的资源，缓存了就会锁死旧版本 */
    applyHtmlHeaders(reply.raw, String(request.id), isSecureRequest(request.headers, request.protocol));
    reply.type("text/html; charset=utf-8");
    return reply.sendFile("index.html");
  });

  /* 只有真实存在的文件才直出；其余一律 404（哈希路由不需要服务端回退） */
  f.get(base + "/*", async (request, reply) => {
    const rel = String((request.params as Record<string, string>)["*"] ?? "").replace(/\.\./g, "").replace(/^\/+/, "");
    if (rel) {
      const candidate = path.resolve(opts.distDir, rel);
      const inside = candidate === opts.distDir || candidate.startsWith(opts.distDir + path.sep);
      if (inside && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const secure = isSecureRequest(request.headers, request.protocol);
        if (path.extname(candidate).toLowerCase() === ".html") applyHtmlHeaders(reply.raw, String(request.id), secure);
        else applyAssetHeaders(reply.raw, secure);
        return reply.sendFile(rel);
      }
    }
    /* 浏览器直接访问（Accept: text/html）就给个空 404，别把 JSON 糊到屏幕上；
       真正缺资源的（JS/CSS/图片）才回结构化错误，方便排查 */
    const accept = String(request.headers.accept ?? "");
    if (accept.includes("text/html")) {
      applyAssetHeaders(reply.raw, isSecureRequest(request.headers, request.protocol));
      return reply.code(404).header("content-type", "text/plain; charset=utf-8").send();
    }
    return reply.code(404).type("application/json; charset=utf-8").send({
      error: { message: "面板里没有这个资源：" + request.url, type: "invalid_request_error", code: "not_found" }
    });
  });
}, { name: "cgw-panel-static" });
