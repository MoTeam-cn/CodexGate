/**
 * 面板加密通道（浏览器侧）。
 *
 * 握手：GET /api/handshake 拿 sid + 服务端临时公钥 + 身份公钥 + 签名；
 * 用 ECDH(P-256) 交换临时公钥 → HKDF-SHA256 → AES-256-GCM 会话密钥。
 * 之后每个 /api 请求都是密文信封，口令与令牌都在里面，请求头里什么都没有。
 *
 * 身份公钥第一次成功后钉在 localStorage（TOFU，像 ssh known_hosts）：
 * 指纹变了就拒绝通信 —— 中间人换公钥会被发现。
 */
const PIN_KEY = "cgw_identity_pin";
const TICKET_KEY = "cgw_panel_ticket";

const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * 面板接口前缀：面板挂在 {panelPath}/ 下，接口就在 {panelPath}/api。
 * 用 "." 相对当前文档地址求值，前缀随便改都不用动前端代码。
 */
function apiBase(): string {
  const dir = new URL(".", location.href).pathname; // "/panel/"
  return dir.replace(/\/+$/, "");                  // "/panel"
}

export interface HandshakeState {
  sid: string;
  key: CryptoKey;
  fingerprint: string;
  initialized: boolean;
}

let state: HandshakeState | null = null;

function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes: Uint8Array<ArrayBuffer>): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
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

export function isInitialized(): boolean {
  return state?.initialized ?? false;
}

/** 弃用当前会话（服务重启、密钥失配时用） */
export function dropChannel(): void {
  state = null;
}

async function deriveKey(priv: CryptoKey, serverPubB64: string, sid: string): Promise<CryptoKey> {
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

/** 建立（或重建）加密会话 */
export async function ensureChannel(): Promise<HandshakeState> {
  if (state) return state;

  const res = await fetch(apiBase() + "/api/handshake", { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error("握手失败：HTTP " + res.status);
  const info = (await res.json()) as {
    sid: string; ephemeralPub: string; identityPub: string; signature: string; fingerprint: string; initialized: boolean;
  };

  /* 校验身份签名：签名覆盖 sid + 服务端临时公钥 */
  const identityKey = await crypto.subtle.importKey(
    "spki", b64ToBytes(info.identityPub), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]
  );
  const signed = new Uint8Array([...enc.encode(info.sid), ...b64ToBytes(info.ephemeralPub)]);
  const sigOk = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, identityKey, b64ToBytes(info.signature), signed);
  if (!sigOk) throw new Error("服务端身份签名校验失败（可能被中间人替换）");

  /* TOFU 钉指纹：第一次记住，之后必须一致 */
  const pinned = localStorage.getItem(PIN_KEY);
  if (pinned && pinned !== info.fingerprint) {
    throw new Error("服务器身份指纹变了（可能被中间人，或系统被重置过）。核对无误后可在登录页选择『信任新指纹』。 ");
  }
  if (!pinned) localStorage.setItem(PIN_KEY, info.fingerprint);

  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const clientPub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const done = await fetch(apiBase() + "/api/handshake", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sid: info.sid, clientPub: bytesToB64(clientPub) })
  });
  if (!done.ok) throw new Error("握手失败：服务端拒绝临时公钥");

  state = {
    sid: info.sid,
    key: await deriveKey(pair.privateKey, info.ephemeralPub, info.sid),
    fingerprint: info.fingerprint,
    initialized: info.initialized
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
  const s = await ensureChannel();
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, s.key, enc.encode(JSON.stringify(payload)));
  const res = await fetch(apiBase() + "/api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sid: s.sid, n: bytesToB64(iv), c: bytesToB64(new Uint8Array(ct)) })
  });
  const raw = await res.json().catch(() => null);
  if (raw && raw.error && !raw.n) return { status: res.status, data: raw };
  if (!raw?.n || !raw?.c) throw new ChannelError("响应格式异常");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(raw.n) }, s.key, b64ToBytes(raw.c));
  return { status: res.status, data: JSON.parse(dec.decode(plain)) };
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
  if (out.status === 401) throw new ChannelError(code === "login_required" ? "需要重新登录" : "口令不对", code || "unauthorized");
  if (out.status >= 400) throw new ChannelError(String(out.data?.error?.message ?? "请求失败 " + out.status), code || "error");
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
