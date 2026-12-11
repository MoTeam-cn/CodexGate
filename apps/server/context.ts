import type { Config } from "#server/types.ts";
import type { Db } from "#server/store/db.ts";
import type { Logger } from "#server/logger.ts";
import type { CredentialManager } from "#server/pool/credentials.ts";
import type { Scheduler } from "#server/pool/scheduler.ts";
import type { RuntimeLogBuffer } from "#server/store/logs.ts";
import type { ModelsService } from "#server/models.ts";
import type { OAuthCallbackServer } from "#server/oauth.ts";

export interface AppContext {
  cfg: Config;
  /** config.yaml 的绝对路径（面板要显示、热更新要回写） */
  configPath: string;
  /** IP_CHECK=block 且出口判定失败时为 true，/v1 会直接 503 */
  egressBlocked: boolean;
  db: Db;
  log: Logger;
  runtimeLog: RuntimeLogBuffer;
  scheduler: Scheduler;
  credentials: CredentialManager;
  models: ModelsService;
  oauth: OAuthCallbackServer;
}
