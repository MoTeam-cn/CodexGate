import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * 面板通道加密（HTTP 上也不出现明文口令/令牌）。
 *
 * 1. 浏览器 GET /api/handshake → { sid, 临时公钥, 身份公钥, 签名 }
 *    签名用持久身份密钥（ECDSA P-256）签「sid + 临时公钥」，浏览器首次成功后把身份公钥
 *    指纹钉进 localStorage（TOFU，类似 ssh known_hosts）；之后指纹一变就硬报错。
 * 2. 浏览器生成自己的临时 ECDH 密钥，双方 ECDH → HKDF-SHA256 → 32 字节会话密钥。
 * 3. 之后 /api 的请求与响应都是 AES-256-GCM 信封，口令/令牌只在密文里。
 *
 * 局限（README 也写了）：HTTP 下首次仍是 TOFU，挡不住主动中间人；
 * 要彻底解决就上 TLS，这一层是 TLS 之外的额外一层。
 */
const SESSION_TTL_MS = 30 * 60 * 1000;

export interface Session {
  key: Buffer | null;
  createdAt: number;
  lastSeen: number;
  authed: boolean;
  /** 登录后签发的持久票据（服务端只存哈希，明文在浏览器） */
  ticketHash: string | null;
}

const sessions = new Map<string, Session>();
const pending = new Map<string, crypto.ECDH>();
let identity: { privateKey: crypto.KeyObject; publicKey: crypto.KeyObject; fingerprint: string } | null = null;

function identityPath(dataDir: string): string {
  return path.join(dataDir, "identity.json");
}

function loadIdentity(dataDir: string) {
  if (identity) return identity;
  const file = identityPath(dataDir);
  let jwk: any = null;
  if (fs.existsSync(file)) {
    try {
      jwk = JSON.parse(fs.readFileSync(file, "utf8")).privateKey ?? null;
    } catch {
      jwk = null;
    }
  }
  if (!jwk) {
    const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    jwk = pair.privateKey.export({ format: "jwk" });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ privateKey: jwk, createdAt: Math.floor(Date.now() / 1000) }, null, 2), { mode: 0o600 });
  }
  const privateKey = crypto.createPrivateKey({ key: jwk, format: "jwk" });
  const publicKey = crypto.createPublicKey(privateKey);
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  identity = { privateKey, publicKey, fingerprint: crypto.createHash("sha256").update(spki).digest("hex") };
  return identity;
}

function groupFingerprint(hex: string): string {
  return hex.toUpperCase().slice(0, 32).replace(/(.{4})(?!$)/g, "$1 ");
}

/** 身份指纹：用于面板展示 / 用户核对 */
export function identityFingerprint(dataDir: string): string {
  return groupFingerprint(loadIdentity(dataDir).fingerprint);
}

/** 会话表上限：不设上限的话，匿名刷 GET /api/handshake 就能把内存撑爆（每次 30 分钟才过期） */
const MAX_SESSIONS = 4096;

function prune(): void {
  const now = Date.now();
  for (const [sid, s] of sessions) {
    if (now - s.lastSeen > SESSION_TTL_MS) {
      sessions.delete(sid);
      pending.delete(sid);
    }
  }
  while (sessions.size >= MAX_SESSIONS) {
    /* Map 按插入顺序迭代：淘汰最早的会话（连同它的 pending 公钥） */
    const oldest = sessions.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    sessions.delete(oldest);
    pending.delete(oldest);
  }
}

/** 第一步：发临时公钥 + 身份签名 */
export function beginHandshake(dataDir: string): {
  sid: string; ephemeralPub: string; identityPub: string; signature: string; fingerprint: string;
} {
  prune();
  const id = loadIdentity(dataDir);
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const sid = crypto.randomBytes(16).toString("base64url");
  const ephemeralPub = ecdh.getPublicKey();
  /* 用 ieee-p1363（r||s 原始格式）：浏览器 WebCrypto 验签只认这种，DER 会验不过 */
  const signature = crypto
    .sign("sha256", Buffer.concat([Buffer.from(sid, "utf8"), ephemeralPub]), { key: id.privateKey, dsaEncoding: "ieee-p1363" })
    .toString("base64");

  sessions.set(sid, { key: null, createdAt: Date.now(), lastSeen: Date.now(), authed: false, ticketHash: null });
  pending.set(sid, ecdh);
  return {
    sid,
    ephemeralPub: ephemeralPub.toString("base64"),
    identityPub: (id.publicKey.export({ type: "spki", format: "der" }) as Buffer).toString("base64"),
    signature,
    fingerprint: groupFingerprint(id.fingerprint)
  };
}

/** 第二步：用浏览器临时公钥推导会话密钥 */
export function completeHandshake(sid: string, clientPubB64: string): boolean {
  prune();
  const s = sessions.get(sid);
  const ecdh = pending.get(sid);
  if (!s || !ecdh) return false;
  try {
    const shared = ecdh.computeSecret(Buffer.from(clientPubB64, "base64"));
    s.key = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.from(sid, "utf8"), Buffer.from("codexgate-panel-v1", "utf8"), 32));
    s.lastSeen = Date.now();
    pending.delete(sid);
    return true;
  } catch {
    return false;
  }
}

export function getSession(sid: string): Session | null {
  const s = sessions.get(sid);
  if (!s) return null;
  if (Date.now() - s.lastSeen > SESSION_TTL_MS) {
    sessions.delete(sid);
    return null;
  }
  s.lastSeen = Date.now();
  return s;
}

export function markAuthed(session: Session, ticketHash: string | null): void {
  session.authed = true;
  session.ticketHash = ticketHash;
}

export function sealForSession(session: Session, payload: unknown): { n: string; c: string } {
  if (!session.key) throw new Error("会话还没完成握手");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", session.key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), "utf8")), cipher.final()]);
  /* 布局必须是「密文 || tag」：WebCrypto 的 AES-GCM 就是把 tag 追加在末尾，
     浏览器才能直接用 subtle.decrypt 解开（tag 放前面的话浏览器必然解密失败） */
  return { n: iv.toString("base64"), c: Buffer.concat([ct, cipher.getAuthTag()]).toString("base64") };
}

export function openFromSession(session: Session, env: { n: string; c: string }): any {
  if (!session.key) throw new Error("会话还没完成握手");
  const raw = Buffer.from(env.c, "base64");
  if (raw.length < 17) throw new Error("信封太短");
  const decipher = crypto.createDecipheriv("aes-256-gcm", session.key, Buffer.from(env.n, "base64"));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  const payload = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString("utf8");
  return JSON.parse(payload);
}

/** 重置系统：清空会话与身份（下次访问重新初始化） */
export function resetHandshakeState(dataDir: string): void {
  sessions.clear();
  pending.clear();
  identity = null;
  const file = identityPath(dataDir);
  if (fs.existsSync(file)) fs.rmSync(file, { force: true });
}
