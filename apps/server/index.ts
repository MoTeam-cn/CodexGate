import fs from "node:fs";
import path from "node:path";
import { parseEnvFile } from "#server/config.ts";
import { redact } from "#server/utils.ts";
import { createApp } from "#server/app.ts";

function loadEnv(): void {
  const file = process.env.CG_ENV_FILE && process.env.CG_ENV_FILE.trim()
    ? process.env.CG_ENV_FILE.trim()
    : path.resolve(process.cwd(), ".env");
  if (!fs.existsSync(file)) return;
  const parsed = parseEnvFile(fs.readFileSync(file, "utf8"));
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

export async function main(): Promise<void> {
  loadEnv();
  const app = await createApp(process.env);
  const cfg = app.ctx.cfg;
  const where = await app.listen(cfg.port, cfg.host);
  app.ctx.log.info("CodexGate 已启动 http://" + where + "  面板 /panel");
  app.ctx.log.info("上游 " + redact(cfg.upstreamBase) + "  出口 " + redact(cfg.upstreamProxy || "direct") + "  指纹 " + cfg.headerMode + "/" + cfg.bodyNormalize);
  /* 出口自检 / 模型目录都放后台：启动必须秒回 */
  void app.runEgressCheck();
  void app.ctx.models.refresh(false).then((r) => app.ctx.log.info("模型目录：" + r.message));

  const shutdown = async (signal: string) => {
    app.ctx.log.info("收到 " + signal + "，正在退出");
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

if ((import.meta as any).main) {
  main().catch((e) => {
    console.error("启动失败:", e);
    process.exit(1);
  });
}
