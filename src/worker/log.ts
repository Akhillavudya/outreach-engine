import { createLogger, type Logger } from "@/server/observability/log";

/**
 * The worker's logger.
 *
 * The implementation moved to `src/server/observability/log.ts` in Phase 10,
 * because the app needs the same one: two loggers would mean two log shapes in
 * one aggregator, and the request-id work (`observability/request-id.ts`) has to
 * put its field into the same lines the worker writes.
 *
 * This file stays so that the twelve job handlers importing `./log` do not all
 * change in a commit that is about observability rather than about jobs. The
 * only thing it adds is the `service` tag.
 */

export { errorFields } from "@/server/observability/log";
export type { Logger, LogLevel } from "@/server/observability/log";

export const logger: Logger = createLogger("worker");
