import { gcm } from "@noble/ciphers/aes.js";
import { p256 } from "@noble/curves/nist.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

/**
 * 纯 JS 的加密实现，给「非安全上下文」用。
 *
 * 背景：浏览器的 \`crypto.subtle\`（WebCrypto）**只在安全上下文存在** ——
 * https 或 localhost/127.0.0.1 才有。内网用 \`http://192.168.x.x:8787\` 打开面板时
 * \`crypto.subtle\` 是 undefined，握手直接跑不起来。
 *
 * 所以这里用 @noble 系列（纯 JS、无 WebCrypto 依赖）实现同一套原语：
 *   ECDH P-256 / HKDF-SHA256 / AES-256-GCM / ECDSA-P256 验签
 * 协议和服务端完全一致，只是换了运算实现。代价是慢一点（纯 JS），但面板流量很小。
 */
export const CRYPTO_VERSION = "noble-p256";

export function generateKeypair(): { priv: Uint8Array; pub: Uint8Array } {
  const priv = p256.utils.randomSecretKey();
  return { priv, pub: p256.getPublicKey(priv, false) };
}

/** ECDH 共享密钥的 x 坐标（32 字节），与 Node 的 ECDH.computeSecret 一致 */
export function ecdhSharedX(priv: Uint8Array, peerPub: Uint8Array): Uint8Array {
  const shared = p256.getSharedSecret(priv, peerPub);
  /* noble 返回 33 字节压缩点（0x02/0x03 + x），取 x */
  return shared.length === 33 ? shared.slice(1) : shared;
}

export function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  return hkdf(sha256, ikm, salt, info, length);
}

/** AES-256-GCM 加密，输出「密文 ‖ 16 字节 tag」（与服务端信封布局一致） */
export function gcmEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Uint8Array {
  return gcm(key, iv).encrypt(plaintext);
}

export function gcmDecrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  return gcm(key, iv).decrypt(data);
}

/**
 * 从 SPKI DER 里取出未压缩公钥点（65 字节）。
 * P-256 的 SPKI 结构固定，点位永远是最后 65 字节。
 */
export function spkiToRawPoint(spki: Uint8Array): Uint8Array {
  return spki.slice(spki.length - 65);
}

/**
 * 身份公钥指纹：SHA-256(SPKI DER) 的前 16 字节，大写、每 4 位一组。
 * 必须由前端自己对 identityPub 现算后去比 pin —— 服务端在握手里回显的
 * fingerprint 字段只是方便，攻击者能一起改，不能当依据。
 */
export function spkiFingerprint(spkiDer: Uint8Array): string {
  const hex = Array.from(sha256(spkiDer)).map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return hex.slice(0, 32).replace(/(.{4})(?!$)/g, "$1 ");
}

/** 验证服务端身份签名（签名是 ieee-p1363 的 r‖s，64 字节；消息内部再做 SHA-256） */
export function verifyEcdsaP256(spkiDer: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    const point = spkiToRawPoint(spkiDer);
    /* lowS:false 必须显式给：noble 默认拒绝 s > n/2 的签名（BIP-0062 的 malleability 策略），
       但 OpenSSL/Node 签名有一半概率是 high-S，不关掉这条校验就会偶发验签失败。 */
    return p256.verify(signature, sha256(message), point, { prehash: false, lowS: false });
  } catch {
    return false;
  }
}
