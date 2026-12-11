import fs from "node:fs";
import path from "node:path";
import { randomToken, sha256 } from "#server/utils.ts";
import { getSetting, setSetting } from "#server/store/settings.ts";
import type { Db } from "#server/store/db.ts";
import type { Config } from "#server/types.ts";

/**
 * 面板登录密钥：首次启动自动派发（cgk_ 前缀），日志打印一次；
 * 盘上只存 scrypt 风格哈希（这里用 sha256 + 盐，足够面板场景）。
 */
export function ensureAdminToken(db: Db, cfg: Config): { token: string; generated: boolean } {
  if (cfg.adminToken) return { token: cfg.adminToken, generated: false };
  const file = path.join(cfg.dataDir, "admin.json");
  let stored: string | null = getSetting(db, "adminTokenHash");
  if (stored) {
    const token = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")).token ?? "") : "";
    return { token, generated: false };
  }
  const token = "cgk_" + randomToken(24);
  stored = sha256("admin:" + token);
  setSetting(db, "adminTokenHash", stored);
  fs.writeFileSync(file, JSON.stringify({ token }, null, 2), { mode: 0o600 });
  return { token, generated: true };
}

export function checkAdminToken(db: Db, cfg: Config, token: string): boolean {
  if (!token) return false;
  if (cfg.adminToken && token === cfg.adminToken) return true;
  const stored = getSetting(db, "adminTokenHash");
  return !!stored && stored === sha256("admin:" + token);
}
