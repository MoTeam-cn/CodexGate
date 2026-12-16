import { all, run, type Db } from "#server/store/db.ts";
import { sealString } from "#server/crypto/vault.ts";
import { accountDataDir, accountAad } from "#server/store/accounts.ts";

/**
 * 历史明文 → 密文迁移（幂等）。
 *
 * 老版本的 accounts / api_keys 里令牌、透传 Key 是明文存的。读取端已兼容两种格式，
 * 这里在启动时把还没加密的行补加密；已损坏（enc1: 但解不开）的行不动，留给人工处理。
 */
export function encryptLegacySecrets(db: Db): { accounts: number; keys: number } {
  const dir = accountDataDir(db);
  let accCount = 0;
  let keyCount = 0;

  const cols = ["access_token", "refresh_token", "id_token", "api_key"];
  const rows = all<{ id: number; access_token: string | null; refresh_token: string | null; id_token: string | null; api_key: string | null }>(
    db, "SELECT id, " + cols.join(", ") + " FROM accounts"
  );
  for (const row of rows) {
    const sets: string[] = [];
    const args: string[] = [];
    for (const col of cols) {
      const v = (row as any)[col] as string | null;
      if (!v || v.startsWith("enc1:")) continue;
      sets.push(col + " = ?");
      args.push(sealString(dir, v, accountAad(row.id, col)));
    }
    if (sets.length) {
      run(db, "UPDATE accounts SET " + sets.join(", ") + " WHERE id = ?", ...args, row.id);
      accCount++;
    }
  }

  const keyRows = all<{ id: number; passthrough_key: string | null }>(db, "SELECT id, passthrough_key FROM api_keys");
  for (const row of keyRows) {
    const v = row.passthrough_key;
    if (!v || v.startsWith("enc1:")) continue;
    run(db, "UPDATE api_keys SET passthrough_key = ? WHERE id = ?", sealString(dir, v, "api_keys:passthrough_key"), row.id);
    keyCount++;
  }
  return { accounts: accCount, keys: keyCount };
}
