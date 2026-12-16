import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { randomToken, sha256 } from "#server/utils.ts";
import { getSetting, setSetting } from "#server/store/settings.ts";
import { sealString, openString } from "#server/crypto/vault.ts";
import type { Db } from "#server/store/db.ts";
import type { Config } from "#server/types.ts";

/**
 * 面板登录密钥：首次启动自动派发（cgk_ 前缀），日志打印一次；
 * 盘上只存 scrypt 风格哈希（这里用 sha256 + 盐，足够面板场景）。
 * admin.json 里的令牌用主密钥加密（AAD=admin:token）；老版本的明文文件仍可读取。
 */
export function ensureAdminToken(db: Db, cfg: Config): { token: string; generated: boolean } {
  if (cfg.adminToken) return { token: cfg.adminToken, generated: false };
  const file = path.join(cfg.dataDir, "admin.json");
  let stored: string | null = getSetting(db, "adminTokenHash");
  if (stored) {
    let token = "";
    try {
      const raw = fs.existsSync(file) ? String(JSON.parse(fs.readFileSync(file, "utf8")).token ?? "") : "";
      token = raw ? openString(cfg.dataDir, raw, "admin:token") : "";
      /* 老版本把令牌明文写在 admin.json：读到就顺手改成密文 */
      if (token && raw && !raw.startsWith("enc1:")) {
        fs.writeFileSync(file, JSON.stringify({ token: sealString(cfg.dataDir, token, "admin:token") }, null, 2), { mode: 0o600 });
      }
    } catch { /* 文件损坏/主密钥不匹配：令牌不可恢复，但不阻塞启动 */ }
    return { token, generated: false };
  }
  const token = "cgk_" + randomToken(24);
  stored = sha256("admin:" + token);
  setSetting(db, "adminTokenHash", stored);
  fs.writeFileSync(file, JSON.stringify({ token: sealString(cfg.dataDir, token, "admin:token") }, null, 2), { mode: 0o600 });
  return { token, generated: true };
}

/** 定长比较，避免按字节提前返回泄露"猜对了几位" */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export function checkAdminToken(db: Db, cfg: Config, token: string): boolean {
  if (!token) return false;
  if (cfg.adminToken && safeEqual(token, cfg.adminToken)) return true;
  const stored = getSetting(db, "adminTokenHash");
  return !!stored && safeEqual(stored, sha256("admin:" + token));
}
