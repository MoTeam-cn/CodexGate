import { H, AUTH_HEADER_NAMES } from "#server/constants.ts";
import {
  applyFingerprintHeaders, clientSessionId, fingerprintIds, getHeader, injectIdentity, injectProtocol,
  setHeader, stripCredentialHeaders, type HeaderPair
} from "#server/guard.ts";
import { applyFingerprintMetadata } from "#server/guard.ts";
import { guardTurnStateEcho } from "#server/pool/turn-state.ts";
import { accountBearer } from "#server/pool/credentials.ts";
import type { Account, ApiKey, Config } from "#server/types.ts";
import type { Db } from "#server/store/db.ts";

export interface BuildHeadersInput {
  cfg: Config;
  db: Db;
  key: ApiKey | null;
  account: Account;
  clientPairs: HeaderPair[];
  sessionKey: string;
  body: Record<string, any>;
  passthrough: boolean;
}

export interface BuiltHeaders {
  pairs: HeaderPair[];
  sessionId: string;
  threadId: string;
  turnStateStripped: boolean;
  fingerprintApplied: boolean;
}

/**
 * 组装上游请求头。顺序：客户端头保真 → 身份注入 → 协议注入 → 指纹收敛 →
 * turn-state 剥离 → 换凭据。凭据头插回客户端原本的位置，而不是删了加到末尾。
 */
export function buildOutboundHeaders(input: BuildHeadersInput): BuiltHeaders {
  const { cfg, db, key, account, clientPairs, sessionKey, body } = input;
  const enforce = key ? key.useCodexFingerprint : true;

  const authSlot = clientPairs.findIndex((p) => AUTH_HEADER_NAMES.has(p.name.toLowerCase()));
  let pairs = stripCredentialHeaders(clientPairs);

  if (!enforce || cfg.injectMissing) injectIdentity(pairs, cfg);

  const seed = account.fingerprintSeed || "acct:" + account.id;
  const { sessionId, threadId } = injectProtocol(pairs, cfg, seed, getHeader(clientPairs, H.sessionId) || getHeader(clientPairs, H.sessionIdLegacy), getHeader(clientPairs, H.threadId) || getHeader(clientPairs, H.conversationId));

  const fp = fingerprintIds(account, cfg, clientSessionId(clientPairs));
  applyFingerprintHeaders(pairs, fp, cfg);
  if (fp) applyFingerprintMetadata(body, fp);

  const turnStateStripped = guardTurnStateEcho(db, sessionKey, account.id, pairs);

  const credValue = input.passthrough && key?.passthroughKey
    ? key.passthroughKey
    : accountBearer(account);

  const insertAt = authSlot >= 0 ? Math.min(authSlot, pairs.length) : pairs.length;
  pairs.splice(insertAt, 0, { name: "Authorization", value: "Bearer " + credValue });

  if (!input.passthrough && account.accountId) setHeader(pairs, H.accountId, account.accountId);
  if (account.authMode === "api_key" && !account.accountId) {
    /* API Key 链路不带 chatgpt-account-id */
  }
  setHeader(pairs, "content-type", "application/json");
  if (!getHeader(pairs, H.userAgent)) setHeader(pairs, H.userAgent, cfg.fingerprintOriginator + "/" + cfg.fingerprintUaVersion);
  if (!getHeader(pairs, H.originator)) setHeader(pairs, H.originator, cfg.fingerprintOriginator);

  return { pairs, sessionId, threadId, turnStateStripped, fingerprintApplied: !!fp };
}

export function pairsToObject(pairs: HeaderPair[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs) out[p.name] = p.value;
  return out;
}
