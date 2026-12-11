/**
 * The FI digest's cron entry (serverless.yml: functions.fidigest) — the thin per-digest
 * wrapper: the whole run lives in digest.ts + digest-config.ts, this file only picks the
 * config and exports the handler Scaleway invokes. The OT function's mirror is digest.ts.
 */
import { cronHandle } from "./digest.js";
import { fiConfig } from "./digest-config.js";

export const handle = (event: unknown, context: unknown) => cronHandle(fiConfig, event, context);
