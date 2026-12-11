import { H } from "#server/constants.ts";
import { noteTurnStateOrigin, turnStateOriginAccount } from "#server/store/sticky.ts";
import { getHeader, setHeader, delHeader, type HeaderPair } from "#server/guard.ts";
import type { Db } from "#server/store/db.ts";

/**
 * turn-state 溯源：上游在响应头铸造的不透明 blob，客户端同一回合原样回带。
 * 跨账号回放是真 Codex 永远不会产生的矛盾信号 → 出站发现是别的号铸造的就剥掉。
 */
export function relayTurnState(db: Db, sessionKey: string, accountId: number, upstreamHeaders: Record<string, string | string[] | undefined>, ttlSec: number): string {
  const raw = upstreamHeaders[H.codexTurnState];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return "";
  noteTurnStateOrigin(db, sessionKey, accountId, ttlSec);
  return value;
}

export function guardTurnStateEcho(db: Db, sessionKey: string, accountId: number, pairs: HeaderPair[]): boolean {
  const incoming = getHeader(pairs, H.codexTurnState);
  if (!incoming) return false;
  const origin = turnStateOriginAccount(db, sessionKey);
  if (origin === null) return false;
  if (origin !== accountId) {
    delHeader(pairs, H.codexTurnState);
    return true;
  }
  return false;
}

export function setTurnState(pairs: HeaderPair[], value: string): void {
  if (!value) { delHeader(pairs, H.codexTurnState); return; }
  setHeader(pairs, H.codexTurnState, value);
}
