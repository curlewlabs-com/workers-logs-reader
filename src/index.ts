// The package's interface: what a caller imports.

export { ABR_LEVEL_UNKNOWN, samplingFailure } from "./abr";
export { utcDayWindow, type DayWindow } from "./day";
export {
  eventsToNdjson,
  partitionEventsByService,
  UNKNOWN_SERVICE,
} from "./events";
export { isCloudflareFirstHitFlake, safeReadText } from "./failure";
export {
  PartialLogsQueryError,
  queryLogEvents,
  type LogsFilter,
  type LogsQueryConfig,
  type LogsQueryResult,
} from "./query-client";
export { interpretQueryResponse, type LogsPage } from "./response";
export {
  queryLogEventCount,
  type LogsCountConfig,
  type LogsCountResult,
} from "./query-count";
