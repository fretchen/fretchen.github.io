/**
 * Platform logger bridge for the shared x402 server core.
 *
 * The moved modules (`x402_server.ts`, `x402_channel_*.ts`) log through `./logger.js`,
 * exactly as they did inside bunny_js / scw_js. But the two runtimes have different
 * loggers: scw_js uses pino (Node), bunny_js uses a console + Loki-flush shim (Deno
 * isolates cannot load pino). So this module is a facade: the consuming package registers
 * its own logger once at startup via `setX402ServerLogger(...)`, and every moved module
 * keeps its verbatim `logger.info(obj, msg)` call surface.
 *
 * Until registration happens (or in the shared package's own tests) the facade falls
 * back to console — logging must never crash a payment path.
 */

export type LogFn = (obj: unknown, msg?: string) => void;

export interface X402ServerLogger {
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
  isLevelEnabled: (level: string) => boolean;
}

const consoleFallback: X402ServerLogger = {
  debug: (obj, msg) => console.debug(msg ?? JSON.stringify(obj)),
  info: (obj, msg) => console.log(msg ?? JSON.stringify(obj)),
  warn: (obj, msg) => console.warn(msg ?? JSON.stringify(obj)),
  error: (obj, msg) => console.error(msg ?? JSON.stringify(obj)),
  isLevelEnabled: () => false,
};

let current: X402ServerLogger = consoleFallback;

/** Called once per runtime by the package's own logger module (bunny_js/src/logger.ts, scw_js/logger.ts). */
export function setX402ServerLogger(impl: X402ServerLogger): void {
  current = impl;
}

export const logger: X402ServerLogger = {
  debug: (obj, msg) => current.debug(obj, msg),
  info: (obj, msg) => current.info(obj, msg),
  warn: (obj, msg) => current.warn(obj, msg),
  error: (obj, msg) => current.error(obj, msg),
  isLevelEnabled: (level) => current.isLevelEnabled(level),
};
