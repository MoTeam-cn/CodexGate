import type { Config } from "#server/types.ts";

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, extra?: unknown): void;
  info(msg: string, extra?: unknown): void;
  warn(msg: string, extra?: unknown): void;
  error(msg: string, extra?: unknown): void;
  child(prefix: string): Logger;
}

export function createLogger(cfg: Pick<Config, "logLevel">, sink?: (level: Level, msg: string) => void): Logger {
  const min = ORDER[cfg.logLevel] ?? 20;
  const emit = (level: Level, prefix: string, msg: string, extra?: unknown) => {
    const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${prefix}${msg}`;
    if (ORDER[level] >= min) {
      if (level === "error") console.error(line, extra ?? "");
      else if (level === "warn") console.warn(line, extra ?? "");
      else console.log(line, extra ?? "");
    }
    if (ORDER[level] >= ORDER.info) sink?.(level, prefix + msg + (extra === undefined ? "" : " " + safeJson(extra)));
  };
  return {
    debug: (m, e) => emit("debug", "", m, e),
    info: (m, e) => emit("info", "", m, e),
    warn: (m, e) => emit("warn", "", m, e),
    error: (m, e) => emit("error", "", m, e),
    child: (prefix: string) => ({
      debug: (m, e) => emit("debug", prefix + " ", m, e),
      info: (m, e) => emit("info", prefix + " ", m, e),
      warn: (m, e) => emit("warn", prefix + " ", m, e),
      error: (m, e) => emit("error", prefix + " ", m, e),
      child: (p2: string) => createLogger(cfg, sink).child(prefix + " " + p2)
    })
  };
}

function safeJson(v: unknown): string {
  try {
    const s = JSON.stringify(v);
    return s.length > 800 ? s.slice(0, 800) + "…" : s;
  } catch {
    return String(v);
  }
}
