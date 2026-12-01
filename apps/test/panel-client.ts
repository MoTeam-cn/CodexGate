import crypto from "node:crypto";

/**
 * 测试用的"浏览器侧"加密客户端：和 web/src/crypto/channel.ts 同一套协议。
 * 握手（ECDH P-256 + HKDF-SHA256）→ AES-256-GCM 信封收发。
 */
export class PanelClient {
  sid = "";
  key: Buffer | null = null;
  identityPub = "";
  fingerprint = "";
  initialized = false;
  ticket = "";

  base: string;
  /** 面板挂载路径（默认 /panel），接口都在它下面 */
  panelPath: string;

  constructor(base: string, panelPath = "/panel") {
    this.base = base;
    this.panelPath = panelPath;
  }

  async handshake(): Promise<void> {
    const res = await fetch(this.base + this.panelPath + "/api/handshake");
    const info = (await res.json()) as any;
    this.sid = info.sid;
    this.identityPub = info.identityPub;
    this.fingerprint = info.fingerprint;
    this.initialized = info.initialized;

    const ecdh = crypto.createECDH("prime256v1");
    ecdh.generateKeys();
    const shared = ecdh.computeSecret(Buffer.from(info.ephemeralPub, "base64"));
    this.key = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.from(info.sid, "utf8"), Buffer.from("codexgate-panel-v1", "utf8"), 32));

    const done = await fetch(this.base + this.panelPath + "/api/handshake", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sid: info.sid, clientPub: ecdh.getPublicKey().toString("base64") })
    });
    if (!done.ok) throw new Error("握手失败");
  }

  /** 校验服务端身份签名（等价浏览器的 TOFU 校验） */
  async verifySignature(): Promise<boolean> {
    const res = await fetch(this.base + this.panelPath + "/api/handshake");
    const info = (await res.json()) as any;
    const pem = Buffer.from(info.identityPub, "base64");
    const keyObj = crypto.createPublicKey({ key: pem, format: "der", type: "spki" });
    const data = Buffer.concat([Buffer.from(info.sid, "utf8"), Buffer.from(info.ephemeralPub, "base64")]);
    return crypto.verify("sha256", data, { key: keyObj, dsaEncoding: "ieee-p1363" }, Buffer.from(info.signature, "base64"));
  }

  async call(payload: Record<string, unknown>): Promise<{ status: number; data: any }> {
    if (!this.key) throw new Error("先 handshake()");
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const body = { ...payload, ticket: this.ticket || undefined };
    const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(body), "utf8")), cipher.final()]);
    /* 与浏览器 WebCrypto 相同布局：密文 || tag */
    const c = Buffer.concat([ct, cipher.getAuthTag()]);
    const res = await fetch(this.base + this.panelPath + "/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sid: this.sid, n: iv.toString("base64"), c: c.toString("base64") })
    });
    const raw = (await res.json()) as any;
    if (raw?.error && !raw.n) return { status: res.status, data: raw };
    const buf = Buffer.from(raw.c, "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, Buffer.from(raw.n, "base64"));
    decipher.setAuthTag(buf.subarray(buf.length - 16));
    const plain = Buffer.concat([decipher.update(buf.subarray(0, buf.length - 16)), decipher.final()]).toString("utf8");
    const data = JSON.parse(plain);
    if (data?.ticket) this.ticket = data.ticket;
    return { status: res.status, data };
  }
}
