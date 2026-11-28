// Builds the shared wire body for a Workers Observability events request.

// One field an event must match: the event's `key` field, a string, equal to
// `value`. Keys are the API's field paths, such as `$metadata.service` or
// `$workers.scriptVersion.id`.
export interface LogsFilter {
  key: string;
  value: string;
}

const DATASET = "cloudflare-workers";

export function buildEventQueryBody(
  config: {
    dataset?: string;
    needle?: string;
    filters?: readonly LogsFilter[];
  },
  fromMs: number,
  toMs: number,
  pageLimit: number,
  cursor: string | undefined,
  queryId = "workers-logs-reader",
): Record<string, unknown> {
  // `parameters.datasets` is required for an ad-hoc query - without it the API
  // tries to resolve `queryId` as a saved query and returns "Query not found".
  // Unnarrowed, the query is account-wide and window-scoped only (timeframe +
  // dataset): every Worker's events in the window come in one stream, which
  // events.ts partitionEventsByService can split afterward. The client adds no
  // service or invocation-type filter of its own - either would silently drop
  // whole Workers or the cron/Durable Object events. `config.needle` and
  // `config.filters` are the narrowing the API applies, and only a caller asking a
  // narrower question sets them.
  const filters = config.filters ?? [];
  const body: Record<string, unknown> = {
    // A label only: with `parameters` given inline, the API runs the query as
    // sent and does not look the id up.
    queryId,
    view: "events",
    limit: pageLimit,
    timeframe: { from: fromMs, to: toMs },
    parameters: {
      datasets: [config.dataset ?? DATASET],
      ...(config.needle !== undefined
        ? { needle: { value: config.needle, isRegex: false, matchCase: true } }
        : {}),
      ...(filters.length > 0
        ? {
            filterCombination: "and",
            filters: filters.map(({ key, value }) => ({
              key,
              operation: "eq",
              type: "string",
              value,
            })),
          }
        : {}),
    },
  };
  if (cursor !== undefined) {
    body.offset = cursor;
    body.offsetDirection = "next";
  }
  return body;
}
