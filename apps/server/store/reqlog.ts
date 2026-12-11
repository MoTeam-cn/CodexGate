import { hasLogFor, insertRequestLog } from "#server/store/logs.ts";
import { nowSec } from "#server/utils.ts";
import type { Db } from "#server/store/db.ts";

/**
 * 请求日志登记表 —— 给"没写日志的请求"兜底。
 *
 * 真实教训：路由里一旦有某条分支没调 insertRequestLog（比如网关自己提前 reject、
 * 或者异常发生在收尾之前），面板上就"这次请求从来没发生过"。
 * 这里用 reqId 做去重：路由照常写日志并把 reqId 登记上；v1 在响应关闭时检查一次，
 * 谁没登记就补一条 auto 日志（outcome=unlogged，一眼能看出是哪条路径漏了）。
 */
const logged = new Set<string>();
const bound = new WeakMap<object, string>();

export function markLogged(reqId: string): void {
  if (!reqId) return;
  logged.add(reqId);
  /* 简单防膨胀：超过 5000 条就整体清空（只影响"是否已登记"的判定，风险可接受） */
  if (logged.size > 5000) logged.clear();
}

export function wasLogged(reqId: string): boolean {
  return !!reqId && logged.has(reqId);
}

import { newRequestId } from "#server/ids.ts";

/**
 * 取这条请求的 reqId：v1 插件早就绑好了就直接用，没有才新建。
 *
 * 血泪教训：v1 绑一个 id、路由又自己 newRequestId() 新建一个，
 * 兜底日志和路由日志用的是**两个不同 id** —— 去重完全失效，
 * 面板上每次请求都变成"占位一条 + 真实一条"两行。
 */
export function takeReqId(target: object): string {
  const bound = reqIdOf(target);
  if (bound) return bound;
  const id = newRequestId();
  bindReqId(target, id);
  (target as any).__cgwReqId = id;
  return id;
}

export function bindReqId(target: object, reqId: string): void {
  bound.set(target, reqId);
}

export function reqIdOf(target: object): string {
  return bound.get(target) ?? "";
}

/** 响应结束时调用：这次请求没有日志就补一条 */
export function ensureLogged(db: Db, target: object, info: {
  protocol: string; status: number; startedAt: number;
  clientIp?: string; userAgent?: string; model?: string;
}): void {
  const reqId = reqIdOf(target);
  if (!reqId) return;

  /*
   * 延后判定：响应 close 往往比路由自己的收尾（写 usage、算 verdict、插日志）更早，
   * 立刻检查会误判"没写日志"从而插一条重复的空日志。等 1.5 秒再确认一次。
   */
  const timer = setTimeout(() => {
    if (wasLogged(reqId)) return;
    /* 库里已经有这条请求的日志（路由写过了）就跳过 */
    if (hasLogFor(db, reqId)) { markLogged(reqId); return; }
    const ok = info.status > 0 && info.status < 400;
  insertRequestLog(db, {
    reqId,
    ts: nowSec(),
    protocol: info.protocol,
    model: info.model ?? "",
    sentModel: info.model ?? "",
    status: info.status || 0,
    outcome: ok ? "ok" : "client_error",
    errorCode: ok ? "" : "unlogged",
    latencyMs: Date.now() - info.startedAt,
    clientIp: info.clientIp ?? "",
    userAgent: info.userAgent ?? "",
    detail: "auto-logged: 仅占位，路由收尾后会被真实日志覆盖"
    });
  }, 4000);
  (timer as any).unref?.();
}
