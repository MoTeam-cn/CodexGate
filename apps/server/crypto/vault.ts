import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * 落盘加密。
 *
 * 主密钥放 data/master.key（权限 0600，32 字节随机），账号令牌等敏感字段一律
 * AES-256-GCM 加密后再进库 —— 数据库被拷走/备份泄露不会直接暴露 token。
 *
 * 诚实说明：主密钥在同一台机器的同一目录里，拿到整盘的人仍然能解。
 * 面板登录口令不在这里 —— 它是单向 scrypt 哈希，忘了只能重置。
 */
const KEY_FILE = "master.key";
/** 缓存必须绑定 dataDir：测试/多数据目录场景下换目录不能继续用上一个目录的密钥 */
let cached: { dir: string; key: Buffer } | null = null;

function loadKey(dataDir: string): Buffer {
  const dir = path.resolve(dataDir);
  if (cached && cached.dir === dir) return cached.key;
  const file = path.join(dir, KEY_FILE);
  let key: Buffer;
  if (fs.existsSync(file)) {
    key = fs.readFileSync(file);
    if (key.length !== 32) throw new Error("master.key 长度不对（应为 32 字节），请重置系统");
  } else {
    fs.mkdirSync(dir, { recursive: true });
    key = crypto.randomBytes(32);
    fs.writeFileSync(file, key, { mode: 0o600 });
  }
  cached = { dir, key };
  return key;
}

/** 清掉内存缓存（重置系统后用） */
export function forgetMasterKey(): void {
  cached = null;
}

export function sealString(dataDir: string, plaintext: string, aad: string): string {
  const key = loadKey(dataDir);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return "enc1:" + iv.toString("base64") + ":" + cipher.getAuthTag().toString("base64") + ":" + ct.toString("base64");
}

export function openString(dataDir: string, sealed: string, aad: string): string {
  if (!sealed.startsWith("enc1:")) return sealed; // 兼容历史明文
  const parts = sealed.split(":");
  const key = loadKey(dataDir);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(parts[1], "base64"));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(Buffer.from(parts[2], "base64"));
  return Buffer.concat([decipher.update(Buffer.from(parts[3], "base64")), decipher.final()]).toString("utf8");
}

export function sealNullable(dataDir: string, value: string | null | undefined, aad: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  return sealString(dataDir, value, aad);
}

export function openNullable(dataDir: string, sealed: string | null | undefined, aad: string): string | null {
  if (!sealed) return null;
  try {
    return openString(dataDir, sealed, aad);
  } catch {
    return null;
  }
}
