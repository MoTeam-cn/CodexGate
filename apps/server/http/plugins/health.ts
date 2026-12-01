import fs from "node:fs";
import path from "node:path";
import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";

export interface HealthOptions { ctx: AppContext; distDir: string }

/** 探活 + 运行时态（带 response schema，Fastify 用它做序列化加速与字段裁剪） */
export default fp<HealthOptions>(async function healthPlugin(f: FastifyInstance, opts: HealthOptions) {
  const startedAt = Date.now();
  f.get("/healthz", {
    schema: {
      response: {
        200: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            uptimeSec: { type: "integer" },
            version: { type: "string" },
            upstream: { type: "string" },
            panelBuilt: { type: "boolean" },
            models: { type: "integer" },
            h2: { type: "boolean" }
          },
          required: ["ok", "uptimeSec", "version", "panelBuilt"]
        }
      }
    }
  }, async () => ({
    ok: true,
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    version: "0.3.0",
    upstream: opts.ctx.cfg.upstreamBase,
    panelBuilt: fs.existsSync(path.join(opts.distDir, "index.html")),
    models: opts.ctx.models.slugs().length,
    h2: opts.ctx.cfg.transportAlpn.trim().toLowerCase().startsWith("h2")
  }));

  f.get("/", async (_request, reply) => reply.redirect("/panel", 302));
}, { name: "cgw-health" });
