import type { IncomingMessage, ServerResponse } from "node:http";
import { readJson } from "#server/http/body.ts";
import { sendError, sendJson } from "#server/http/respond.ts";
import { handlePanelApi } from "#server/panel/api.ts";
import { beginHandshake, completeHandshake, getSession, markAuthed, openFromSession, sealForSession, identityFingerprint } from "#server/crypto/handshake.ts";
import { checkTicket, isInitialized, issueTicket, revokeAllTickets, revokeTicket, setAdminPassword, verifyAdminPassword } from "#server/store/admin.ts";
import type { AppContext } from "#server/context.ts";
import { VERSION } from "#server/version.ts";

/**
 * 面板安全通道：
 *
 *   GET  /api/handshake   明文，只返回公钥/签名/指纹（没有秘密）
 *   POST /api/handshake   提交浏览器临时公钥，双方推导会话密钥
 *   POST /api             加密信封，body 解出 { action, query, body, ticket }
 *
 * 首次访问没初始化 → action=auth.setup 设口令；之后 auth.login（口令或持久票据）。
 * 除握手与 setup/login/status 之外的动作都要求会话已认证。
 */
export interface SecureHandle {
  /** GET {panelPath}/api/handshake */
  handshakeGet: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** POST {panelPath}/api/handshake */
  handshakePost: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** POST {panelPath}/api（加密信封） */
  apiPost: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}

const ENVELOPE_MAX = 8 * 1024 * 1024;

/**
 * 登录/初始化口令的失败限流（进程内，按来源 IP）。
 * 通道虽然是加密的，但任何人都能自己发起握手后枚举口令；scrypt 只让每次尝试变慢，
 * 不加限流就可以被无成本地持续尝试。这里 15 分钟内连续失败 8 次锁 15 分钟。
 */
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 8;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const loginFails = new Map<string, { count: number; first: number; lockedUntil: number }>();

function clientKey(req: IncomingMessage): string {
  return String(req.socket?.remoteAddress ?? "unknown");
}

function loginLocked(req: IncomingMessage): number {
  const k = clientKey(req);
  const st = loginFails.get(k);
  if (!st) return 0;
  const now = Date.now();
  if (st.lockedUntil > now) return Math.ceil((st.lockedUntil - now) / 1000);
  if (now - st.first > LOGIN_WINDOW_MS) loginFails.delete(k);
  return 0;
}

function noteLoginFailure(req: IncomingMessage): void {
  const k = clientKey(req);
  const now = Date.now();
  const st = loginFails.get(k) ?? { count: 0, first: now, lockedUntil: 0 };
  if (now - st.first > LOGIN_WINDOW_MS) { st.count = 0; st.first = now; }
  st.count++;
  if (st.count >= LOGIN_MAX_FAILS) { st.lockedUntil = now + LOGIN_LOCK_MS; st.count = 0; st.first = now; }
  loginFails.set(k, st);
  if (loginFails.size > 2000) {
    /* 防内存膨胀：清掉已经过期的记录 */
    for (const [key, v] of loginFails) if (v.lockedUntil <= now && now - v.first > LOGIN_WINDOW_MS) loginFails.delete(key);
  }
}

function noteLoginSuccess(req: IncomingMessage): void {
  loginFails.delete(clientKey(req));
}

export function createSecureApi(ctx: AppContext): SecureHandle {
  const { db, cfg } = ctx;
  const dataDir = cfg.dataDir;

  async function handshakeGet(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const info = beginHandshake(dataDir);
    sendJson(res, 200, { ...info, initialized: isInitialized(db), serverTime: Date.now() });
  }

  async function handshakePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson<{ sid?: string; clientPub?: string }>(req, 64 * 1024).catch(() => ({} as any));
    if (!body.sid || !body.clientPub) {
      sendError(res, { status: 400, code: "bad_handshake", message: "缺少 sid 或 clientPub" });
      return;
    }
    const ok = completeHandshake(body.sid, body.clientPub);
    sendJson(res, ok ? 200 : 400, { ok });
  }

  async function apiPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const envelope = await readJson<{ sid?: string; n?: string; c?: string }>(req, ENVELOPE_MAX).catch(() => ({} as any));
    if (!envelope.sid || !envelope.n || !envelope.c) {
      sendError(res, { status: 400, code: "bad_envelope", message: "信封格式不对（需要 sid / n / c）" });
      return;
    }
    const session = getSession(envelope.sid);
    if (!session || !session.key) {
      sendJson(res, 409, { error: { code: "handshake_required", message: "会话不存在或已过期，请重新握手" } });
      return;
    }

    let payload: any;
    try {
      payload = openFromSession(session, { n: envelope.n, c: envelope.c });
    } catch {
      sendJson(res, 400, { error: { code: "bad_cipher", message: "解密失败（会话密钥不匹配）" } });
      return;
    }

    const action = String(payload?.action ?? "");
    const params = payload?.body ?? {};
    const query: Record<string, unknown> = payload?.query ?? {};
    const ticket = typeof payload?.ticket === "string" ? payload.ticket : "";

    /* 会话没认证但带了有效票据 → 自动登录（服务重启后不用再输口令） */
    if (!session.authed && ticket && checkTicket(db, ticket)) markAuthed(session, ticket);

    const reply = (status: number, obj: unknown): void => sendJson(res, status, sealForSession(session, obj));
    const fail = (status: number, code: string, message: string): void =>
      reply(status, { error: { message, code, type: "invalid_request_error" } });

    switch (action) {
      case "sys.status":
        reply(200, {
          initialized: isInitialized(db),
          authed: session.authed,
          fingerprint: identityFingerprint(dataDir),
          ticketValid: !!ticket && checkTicket(db, ticket),
          /* 前端拿这个去和 GitHub 最新 release 比，后端不替它查 */
          version: VERSION
        });
        return;

      case "auth.setup": {
        if (isInitialized(db)) {
          fail(409, "already_initialized", "系统已经初始化过了；忘记口令用 cli.ts reset-key 重置");
          return;
        }
        const lockSec = loginLocked(req);
        if (lockSec > 0) {
          fail(429, "too_many_attempts", "尝试次数过多，请 " + Math.ceil(lockSec / 60) + " 分钟后再试");
          return;
        }
        const password = String(params.password ?? "");
        if (password.length < 8) {
          fail(400, "weak_password", "口令至少 8 位");
          return;
        }
        try {
          setAdminPassword(db, password);
        } catch (e: any) {
          fail(500, "setup_failed", "初始化失败：" + e.message);
          return;
        }
        const raw = issueTicket(db, "初始化");
        markAuthed(session, raw);
        noteLoginSuccess(req);
        ctx.log.info("面板完成初始化（口令已设置，哈希存库）");
        reply(200, { ok: true, ticket: raw });
        return;
      }

      case "auth.login": {
        if (!isInitialized(db)) {
          fail(409, "not_initialized", "系统还没初始化，先设置口令");
          return;
        }
        const password = typeof params.password === "string" ? params.password : "";
        if (password) {
          const lockSec = loginLocked(req);
          if (lockSec > 0) {
            fail(429, "too_many_attempts", "尝试次数过多，请 " + Math.ceil(lockSec / 60) + " 分钟后再试");
            return;
          }
          if (!verifyAdminPassword(db, password)) {
            noteLoginFailure(req);
            const left = LOGIN_MAX_FAILS - (loginFails.get(clientKey(req))?.count ?? 0);
            fail(401, "bad_password", "口令不对" + (left > 0 && left <= 3 ? "（再错 " + left + " 次会暂时锁定）" : ""));
            return;
          }
          noteLoginSuccess(req);
          const raw = issueTicket(db, "登录");
          markAuthed(session, raw);
          reply(200, { ok: true, ticket: raw });
          return;
        }
        if (ticket && checkTicket(db, ticket)) {
          markAuthed(session, ticket);
          reply(200, { ok: true, ticket });
          return;
        }
        fail(401, "login_required", "需要口令或有效票据");
        return;
      }

      case "auth.logout": {
        if (ticket) revokeTicket(db, ticket);
        session.authed = false;
        session.ticketHash = null;
        reply(200, { ok: true });
        return;
      }

      case "auth.password": {
        if (!session.authed) {
          fail(401, "login_required", "先登录");
          return;
        }
        const current = String(params.current ?? "");
        const next = String(params.next ?? "");
        if (!verifyAdminPassword(db, current)) {
          noteLoginFailure(req);
          fail(401, "bad_password", "当前口令不对");
          return;
        }
        noteLoginSuccess(req);
        if (next.length < 8) {
          fail(400, "weak_password", "新口令至少 8 位");
          return;
        }
        setAdminPassword(db, next); // 会吊销所有票据
        const raw = issueTicket(db, "改密后");
        markAuthed(session, raw);
        ctx.log.info("面板口令已修改（所有旧票据吊销）");
        reply(200, { ok: true, ticket: raw });
        return;
      }

      default:
        break;
    }

    if (!session.authed) {
      fail(401, "login_required", "未登录");
      return;
    }

    /* 已认证但带来的票据已被吊销（比如别处改了口令）→ 403，让前端明确要求重新登录 */
    if (ticket && !checkTicket(db, ticket)) {
      reply(403, { error: { code: "ticket_revoked", type: "invalid_request_error", message: "登录票据已被吊销（口令可能被修改），请重新登录" } });
      return;
    }

    /* 交给原来的动作式分发器：拼一个带 query 的 url + 已经解析好的 body */
    const search = new URLSearchParams({ action });
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== "") search.set(k, String(v));
    const fakeUrl = "/panel/api?" + search.toString();

    /* 用一个捕获式 res：原来的动作分发器写什么 JSON，我们翻译成密文回包 */
    const capture = makeCapture();
    try {
      await handlePanelApi(ctx, req, capture.res as any, { action, body: params, authed: true, url: fakeUrl });
      const text = Buffer.concat(capture.chunks).toString("utf8");
      let parsed: unknown = {};
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { error: { message: "面板响应非 JSON", code: "panel_error" } };
      }
      reply(capture.status, parsed);
    } catch (e: any) {
      ctx.log.warn("面板动作失败 " + action + "：" + e.message);
      fail(500, "panel_error", e.message);
    }
  }

  return { handshakeGet, handshakePost, apiPost };
}

/** 捕获式响应：动作分发器以为自己在写 socket，其实我们把 JSON 收下来加密回去 */
function makeCapture(): { res: unknown; status: number; chunks: Buffer[] } {
  const cap: any = { status: 200, headers: {} as Record<string, string>, chunks: [] as Buffer[], headersSent: false, writableEnded: false };
  const res: any = {
    get headersSent() { return cap.headersSent; },
    get writableEnded() { return cap.writableEnded; },
    writeHead(status: number, headers?: Record<string, unknown>) {
      cap.status = status;
      if (headers) for (const [k, v] of Object.entries(headers)) cap.headers[k.toLowerCase()] = String(v);
      cap.headersSent = true;
      return res;
    },
    setHeader(k: string, v: unknown) { cap.headers[k.toLowerCase()] = String(v); },
    getHeader(k: string) { return cap.headers[k.toLowerCase()]; },
    removeHeader(k: string) { delete cap.headers[k.toLowerCase()]; },
    write(chunk: any) { cap.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true; },
    end(chunk?: any) {
      if (chunk) cap.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      cap.writableEnded = true;
    }
  };
  return { res, get status() { return cap.status; }, chunks: cap.chunks };
}

/** 未初始化 / 未登录时给前端的统一响应（保留明文，仅状态信息） */
export function sendStatusPlain(_res: ServerResponse, initialized: boolean, authed: boolean): void {
  sendJson(_res, 200, { initialized, authed });
}

export { revokeAllTickets };
