#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { configFilePath, loadConfigFile } from "#server/config-file.ts";
import { loadConfig } from "#server/config.ts";
import { openDb } from "#server/store/db.ts";
import { isInitialized, resetAdmin, revokeAllTickets, setAdminPassword, ticketCount } from "#server/store/admin.ts";
import { resetHandshakeState, identityFingerprint } from "#server/crypto/handshake.ts";
import { forgetMasterKey } from "#server/crypto/vault.ts";

/**
 * 命令行运维（面板口令是单向哈希，忘了只能走这里）：
 *
 *   node server/cli.ts status              看是否初始化、指纹、票据数
 *   node server/cli.ts reset-key           清掉口令 → 下次访问网页重新初始化
 *   node server/cli.ts set-key <新口令>     直接设新口令（会吊销所有登录票据）
 *   node server/cli.ts reset-all --yes     清库 + 清主密钥 + 清身份（彻底重来）
 */
const USAGE = `用法：
  node server/cli.ts status
  node server/cli.ts reset-key
  node server/cli.ts set-key <新口令>
  node server/cli.ts reset-all --yes [--keep-config]

环境变量：DATA_DIR 指定数据目录（默认取自 config.yaml）`;

function resolveCtx(): { dataDir: string; db: ReturnType<typeof openDb> } {
  const env = process.env;
  const fileCfg = loadConfigFile(configFilePath(env));
  const cfg = loadConfig({ ...fileCfg.env, ...env });
  return { dataDir: cfg.dataDir, db: openDb(cfg.dataDir) };
}

const argv = process.argv.slice(2);
const cmd = argv[0] ?? "status";

try {
  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    process.exit(0);
  }

  if (cmd === "status") {
    const { dataDir, db } = resolveCtx();
    console.log("数据目录      " + dataDir);
    console.log("是否初始化    " + (isInitialized(db) ? "是" : "否（打开网页会要求设置口令）"));
    console.log("身份指纹      " + identityFingerprint(dataDir));
    console.log("有效票据      " + ticketCount(db) + " 张");
    process.exit(0);
  }

  if (cmd === "reset-key") {
    const { dataDir, db } = resolveCtx();
    resetAdmin(db);
    resetHandshakeState(dataDir);
    console.log("已清空面板口令与所有票据（数据目录：" + dataDir + "）");
    console.log("下次打开网页会要求重新初始化。");
    process.exit(0);
  }

  if (cmd === "set-key") {
    const next = argv[1] ?? "";
    if (next.length < 8) {
      console.error("新口令至少 8 位");
      process.exit(1);
    }
    const { dataDir, db } = resolveCtx();
    setAdminPassword(db, next);
    resetHandshakeState(dataDir);
    console.log("面板口令已更新，所有旧票据已吊销。");
    process.exit(0);
  }

  if (cmd === "reset-all") {
    if (!argv.includes("--yes")) {
      console.error("这会删掉数据库（账号、密钥、日志）与主密钥，确认请加 --yes");
      process.exit(1);
    }
    const { dataDir, db } = resolveCtx();
    db.raw.close();
    const keepConfig = argv.includes("--keep-config");
    for (const entry of fs.readdirSync(dataDir)) {
      if (keepConfig && entry === "config.yaml") continue;
      fs.rmSync(path.join(dataDir, entry), { recursive: true, force: true });
    }
    forgetMasterKey();
    console.log("已重置系统：数据目录已清空（" + dataDir + "）");
    process.exit(0);
  }

  console.error("未知命令：" + cmd + "\n\n" + USAGE);
  process.exit(1);
} catch (e: any) {
  console.error("执行失败：" + (e?.message ?? String(e)));
  process.exit(1);
}
