import { tSrc } from "@/i18n/index.ts";
import {
  ecdhSharedX,
  gcmDecrypt,
  gcmEncrypt,
  generateKeypair,
  hkdfSha256,
  spkiFingerprint,
  verifyEcdsaP256
} from "@/crypto/noble-fallback.ts";

/**
 * 面板加密通道（浏览器侧）。
 *
 * 握手：GET {panelPath}/api/handshake 拿 sid + 服务端临时公钥 + 身份公钥 + 签名；
 * ECDH(P-256) 交换临时公钥 → HKDF-SHA256 → AES-256-GCM 会话密钥；
 * 之后每个 /api 请求都是密文信封，口令与令牌都在里面。
 *
 * 身份公钥首次成功后钉在 localStorage（TOFU）：指纹变了就拒绝通信。
 *
 * 运算实现有两套，按环境自动选：
 *   WebCrypto —— 安全上下文（https / localhost）才有，原生实现、快
 *   noble     —— 纯 JS，内网 http://192.168.x.x 这种非安全上下文靠它
 */
const PIN_KEY = "cgw_identity_pin";
const TICKET_KEY = "cgw_panel_ticket";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** WebCrypto 只在安全上下文存在；没有就退回纯 JS 实现 */
const hasWebCrypto = typeof crypto !== "undefined" && !!crypto.subtle && typeof crypto.subtle.generateKey === "function";

export interface HandshakeState {
  sid: string;
  fingerprint: string;
  initialized: boolean;
  /** 实际使用的实现，界面上可以显示出来方便排查 */
  backend: "webcrypto" | "noble";
}

type KeyMaterial = CryptoKey | Uint8Array;

let state: (HandshakeState & { key: KeyMaterial; priv?: any }) | null = null;

function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function randomBytes(n: number): Uint8Array {
  /* getRandomValues 不受安全上下文限制，非 https 也能用 */
  return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(n)));
}

/**
 * 面板接口前缀：面板挂在 {panelPath}/ 下，接口就在 {panelPath}/api。
 * 用 "." 相对当前文档地址求值，前缀随便改都不用动前端代码。
 */
function apiBase(): string {
  const dir = new URL(".", location.href).pathname;
  return dir.replace(/\/+$/, "");
}

export function getPinnedFingerprint(): string {
  return localStorage.getItem(PIN_KEY) ?? "";
}

export function forgetPin(): void {
  localStorage.removeItem(PIN_KEY);
}

export function getTicket(): string {
  return localStorage.getItem(TICKET_KEY) ?? "";
}

export function setTicket(ticket: string): void {
  if (ticket) localStorage.setItem(TICKET_KEY, ticket);
  else localStorage.removeItem(TICKET_KEY);
}

export function getFingerprint(): string {
  return state?.fingerprint ?? getPinnedFingerprint();
}

export function getBackend(): "webcrypto" | "noble" {
  return state?.backend ?? (hasWebCrypto ? "webcrypto" : "noble");
}

export function isInitialized(): boolean {
  return state?.initialized ?? false;
}

export function dropChannel(): void {
  state = null;
}

/* ---------------- WebCrypto 实现 ---------------- */

async function wcDeriveKey(priv: CryptoKey, serverPubB64: string, sid: string): Promise<CryptoKey> {
  const peer = await crypto.subtle.importKey("raw", b64ToBytes(serverPubB64), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, priv, 256);
  const hkdfKey = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  const okm = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode(sid), info: enc.encode("codexgate-panel-v1") },
    hkdfKey,
    256
  );
  return crypto.subtle.importKey("raw", okm, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/* ---------------- 统一入口 ---------------- */

async function deriveSessionKey(priv: any, serverPubB64: string, sid: string): Promise<KeyMaterial> {
  if (hasWebCrypto) return wcDeriveKey(priv, serverPubB64, sid);
  const shared = ecdhSharedX(priv as Uint8Array, b64ToBytes(serverPubB64));
  return hkdfSha256(shared, enc.encode(sid), enc.encode("codexgate-panel-v1"), 32);
}

async function encryptWith(key: KeyMaterial, iv: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  if (hasWebCrypto) {
    return new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as unknown as BufferSource }, key as CryptoKey, data as unknown as BufferSource)
    );
  }
  return gcmEncrypt(key as Uint8Array, iv, data);
}

async function decryptWith(key: KeyMaterial, iv: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  if (hasWebCrypto) {
    return new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as unknown as BufferSource }, key as CryptoKey, data as unknown as BufferSource)
    );
  }
  return gcmDecrypt(key as Uint8Array, iv, data);
}

async function verifyIdentity(identityPubB64: string, message: Uint8Array, signatureB64: string): Promise<boolean> {
  const sig = b64ToBytes(signatureB64);
  const spki = b64ToBytes(identityPubB64);
  if (hasWebCrypto) {
    const key = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      sig as unknown as BufferSource,
      message as unknown as BufferSource
    );
  }
  return verifyEcdsaP256(spki, message, sig);
}

/** 建立（或重建）加密会话 */
export async function ensureChannel(): Promise<HandshakeState> {
  if (state) return state;

  const res = await fetch(apiBase() + "/api/handshake", { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(tSrc("握手失败：HTTP ") + res.status);
  const info = (await res.json()) as {
    sid: string; ephemeralPub: string; identityPub: string; signature: string; fingerprint: string; initialized: boolean;
  };

  /* 校验身份签名：签名覆盖 sid + 服务端临时公钥 */
  const signed = new Uint8Array([...enc.encode(info.sid), ...b64ToBytes(info.ephemeralPub)]);
  const sigOk = await verifyIdentity(info.identityPub, signed, info.signature);
  if (!sigOk) throw new Error(tSrc("服务端身份签名校验失败（可能被中间人替换）"));

  /* 指纹必须由本地对 identityPub 现算：回显的 info.fingerprint 可被中间人同步篡改 */
  const actualFingerprint = spkiFingerprint(b64ToBytes(info.identityPub));

  /* TOFU 钉指纹：第一次记住，之后必须一致 */
  const pinned = localStorage.getItem(PIN_KEY);
  if (pinned && pinned !== actualFingerprint) {
    throw new Error(tSrc("服务器身份指纹变了（可能是中间人，或系统被重置过）。核对无误后可在登录页选择『信任新指纹』。 "));
  }
  if (!pinned) localStorage.setItem(PIN_KEY, actualFingerprint);

  let clientPub: Uint8Array;
  let priv: any;
  if (hasWebCrypto) {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"])) as CryptoKeyPair;
    priv = pair.privateKey;
    clientPub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  } else {
    const kp = generateKeypair();
    priv = kp.priv;
    clientPub = kp.pub;
  }

  const done = await fetch(apiBase() + "/api/handshake", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sid: info.sid, clientPub: bytesToB64(clientPub) })
  });
  if (!done.ok) throw new Error(tSrc("握手失败：服务端拒绝临时公钥"));

  const key = await deriveSessionKey(priv, info.ephemeralPub, info.sid);
  state = {
    sid: info.sid,
    fingerprint: actualFingerprint,
    initialized: info.initialized,
    backend: hasWebCrypto ? "webcrypto" : "noble",
    key
  };
  return state;
}

export class ChannelError extends Error {
  code: string;
  constructor(message: string, code = "channel_error") {
    super(message);
    this.code = code;
  }
}

async function postEnvelope(payload: unknown): Promise<{ status: number; data: any }> {
  const s = (await ensureChannel()) as NonNullable<typeof state>;
  const iv = randomBytes(12);
  const ct = await encryptWith(s.key, iv, enc.encode(JSON.stringify(payload)));
  const res = await fetch(apiBase() + "/api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sid: s.sid, n: bytesToB64(iv), c: bytesToB64(ct) })
  });
  const raw = await res.json().catch(() => null);
  if (raw && raw.error && !raw.n) return { status: res.status, data: raw };
  if (!raw?.n || !raw?.c) throw new ChannelError(tSrc("响应格式异常"));
  const plain = await decryptWith(s.key, b64ToBytes(raw.n), b64ToBytes(raw.c));
  return { status: res.status, data: JSON.parse(dec.decode(plain as any)) };
}

export interface SecurePayload {
  action: string;
  query?: Record<string, unknown>;
  body?: unknown;
}

/**
 * 测试注入点：单测里不想跑真加密，就把传输层换掉（生产永远走加密通道）。
 * 这样 composable 状态机/请求计数的测试继续有意义，加密本身由集成测试覆盖。
 */
export type Transport = (payload: SecurePayload) => Promise<any>;
let transport: Transport | null = null;

export function setTransport(t: Transport | null): void {
  transport = t;
}

/** 通过加密通道调用一个面板动作 */
export async function secureCall(payload: SecurePayload): Promise<any> {
  if (transport) return transport(payload);
  const send = () => postEnvelope({ ...payload, ticket: getTicket() || undefined });

  let out: { status: number; data: any };
  try {
    out = await send();
    if (out.status === 409 && out.data?.error?.code === "handshake_required") {
      dropChannel();
      out = await send();
    }
  } catch {
    dropChannel();
    out = await send();
  }

  const code = String(out.data?.error?.code ?? "");
  if (out.status === 401) throw new ChannelError(code === "login_required" ? tSrc("需要重新登录") : tSrc("口令不对"), code || "unauthorized");
  if (out.status >= 403 && out.status < 500) throw new ChannelError(String(out.data?.error?.message ?? tSrc("请求失败 ") + out.status), code || "error");
  if (out.status >= 500) throw new ChannelError(String(out.data?.error?.message ?? tSrc("服务端错误 ") + out.status), code || "server_error");
  return out.data;
}

export const authApi = {
  status: () => secureCall({ action: "sys.status" }),
  setup: (password: string) => secureCall({ action: "auth.setup", body: { password } }),
  login: (password: string) => secureCall({ action: "auth.login", body: { password } }),
  loginWithTicket: () => secureCall({ action: "auth.login", body: {} }),
  logout: () => secureCall({ action: "auth.logout" }),
  changePassword: (current: string, next: string) => secureCall({ action: "auth.password", body: { current, next } })
};
