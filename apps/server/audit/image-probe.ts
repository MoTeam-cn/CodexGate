import { imageUrlForBase } from "#server/oauth.ts";
import { requestBuffer } from "#server/net/request.ts";
import { accountBearer } from "#server/pool/credentials.ts";
import { getHeader, injectIdentity } from "#server/guard.ts";
import { H } from "#server/constants.ts";
import type { Account, Config } from "#server/types.ts";

/**
 * 生图自检：真的向上游发一次 /images/generations，确认
 * 1) 这个模型 id 上游认；2) 账号有生图权限；3) 网关能把响应解出来并转发。
 *
 * 判据不看"有没有图存下来"，而是看响应里 data[0].b64_json 能否解码出图片魔数，
 * 这样一次调用就能区分「模型不支持」「账号没权限」「出口被拦」「返回了坏图」。
 */
export interface ImageProbeResult {
  ok: boolean;
  model: string;
  accountId: number | null;
  status: number;
  latencyMs: number;
  bytes: number;
  format: string | null;
  message: string;
}

const PROMPT = "a single red dot centered on a white background, minimal, flat";

/** 从图片字节嗅探格式，避免把 HTML 错误页当成图片 */
function sniffFormat(buf: Buffer): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (buf.length >= 6 && buf.toString("ascii", 0, 3) === "GIF") return "gif";
  return null;
}

export async function probeImage(
  cfg: Config,
  account: Account,
  model: string,
  kind: "generations" | "edits" = "generations"
): Promise<ImageProbeResult> {
  const started = Date.now();
  const pairs = [
    { name: H.originator, value: cfg.fingerprintOriginator },
    { name: H.userAgent, value: cfg.fingerprintOriginator + "/" + cfg.fingerprintUaVersion }
  ];
  injectIdentity(pairs, cfg);

  const headers: Record<string, string> = {
    authorization: "Bearer " + accountBearer(account),
    "content-type": "application/json",
    accept: "application/json",
    originator: getHeader(pairs, H.originator),
    "user-agent": getHeader(pairs, H.userAgent)
  };
  if (account.accountId) headers["chatgpt-account-id"] = account.accountId;

  const body = JSON.stringify({ model, prompt: PROMPT, n: 1, size: "1024x1024", quality: "low" });

  const res = await requestBuffer(imageUrlForBase(cfg.upstreamBase, kind), {
    cfg, method: "POST", headers, body, timeoutMs: cfg.imageTimeoutMs ?? 180000, maxBytes: 32 * 1024 * 1024
  });
  const latencyMs = Date.now() - started;
  const text = res.body.toString("utf8");
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* 可能不是 JSON */ }

  const base = { model, accountId: account.id, status: res.status, latencyMs, bytes: 0, format: null as string | null };

  if (res.status !== 200) {
    const detail = String(parsed?.error?.message ?? parsed?.detail ?? text.slice(0, 200));
    const code = String(parsed?.error?.code ?? "");
    let message = "上游返回 HTTP " + res.status + "：" + detail.slice(0, 160);
    if (code === "model_not_found" || /model.*(not found|not supported|does not exist)/i.test(detail)) {
      message = "上游不认这个生图模型（" + model + "）：换一个模型 id（常见 gpt-image-1）再测";
    } else if (res.status === 401 || res.status === 403) {
      message = "账号被拒（HTTP " + res.status + "）：可能没生图权限或令牌过期 —— " + detail.slice(0, 120);
    }
    return { ...base, ok: false, message };
  }

  const item = parsed?.data?.[0];
  if (!item) return { ...base, ok: false, message: "响应里没有 data[0]（上游返回结构异常）" };

  const b64 = String(item.b64_json ?? "");
  if (!b64) return { ...base, ok: false, message: "响应里没有 b64_json（只有 URL 时客户端需要自己下载）" };

  const buf = Buffer.from(b64, "base64");
  const format = sniffFormat(buf);
  if (!format) {
    return { ...base, bytes: buf.length, ok: false, message: "解出来的不是图片（" + buf.length + " 字节，疑似错误页）" };
  }
  return {
    ...base,
    ok: true, bytes: buf.length, format,
    message: "通过：返回 " + format + " 图片 " + Math.round(buf.length / 1024) + " KB，用时 " + latencyMs + " 毫秒"
  };
}
