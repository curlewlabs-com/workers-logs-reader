// Reads event counts as reported by Workers Observability with bounded sampling recovery.

import { ABR_LEVEL_UNKNOWN } from "./abr";
import { buildEventQueryBody } from "./event-query";
import {
  DEFAULT_SAMPLING_BACKOFF_MS,
  DEFAULT_SAMPLING_RETRIES,
  type LogsQueryConfig,
} from "./query-client";
import type { LogsPage } from "./response";

interface Window {
  fromMs: number;
  toMs: number;
}

export interface LogsCountConfig
  extends
    Window,
    Pick<LogsQueryConfig, "needle" | "filters" | "now" | "sleep"> {
  deadlineMs: number;
  queryId?: string;
  readPage: (body: Record<string, unknown>) => Promise<LogsPage>;
  assertEvent?: (event: unknown) => void;
  // Runs after an incomplete broad window or a narrowed slice returns a count.
  // A page-limit refusal precedes this check. True must stay true as that
  // window or slice's lower bound grows.
  isConclusive?: (count: number) => boolean;
}

type PageLimit = {
  kind: "unresolved_budget";
  reason: "page_limit";
  window: Window;
};

export type LogsCountResult =
  | { kind: "full_resolution"; count: number }
  | { kind: "conclusive"; count: number; abrLevel: number }
  | { kind: "unresolved_sampled"; window: Window; abrLevel: number }
  | { kind: "unresolved_unknown_level"; window: Window }
  | PageLimit
  | {
      kind: "unresolved_budget";
      reason: "deadline";
      window: Window;
      abrLevel: number;
    };

const PAGE_LIMIT = 100;
const MAX_PAGES = 20;
const NARROW_WINDOW_MS = 60_000;

export async function queryLogEventCount(
  config: LogsCountConfig,
): Promise<LogsCountResult> {
  const whole = { fromMs: config.fromMs, toMs: config.toMs };
  const full = await countWindow(config, whole);
  if (full.kind === "unresolved_budget") return full;
  if (full.abrLevel === 1)
    return { kind: "full_resolution", count: full.count };
  if (config.isConclusive?.(full.count)) {
    return { kind: "conclusive", count: full.count, abrLevel: full.abrLevel };
  }
  if (full.abrLevel === ABR_LEVEL_UNKNOWN)
    return { kind: "unresolved_unknown_level", window: whole };

  if (
    !Number.isFinite(whole.fromMs) ||
    !Number.isFinite(whole.toMs) ||
    whole.toMs < whole.fromMs
  )
    throw new RangeError("logs count query window has invalid bounds");

  // The initial sampled scan overlaps these slices and cannot contribute twice.
  console.warn(
    `[workers-logs-reader] narrowing sampled count window [${whole.fromMs}..${whole.toMs}] (abr_level=${full.abrLevel})`,
  );
  let count = 0;
  for (
    let fromMs = whole.fromMs;
    fromMs <= whole.toMs;
    fromMs += NARROW_WINDOW_MS
  ) {
    const window = {
      fromMs,
      toMs: Math.min(fromMs + NARROW_WINDOW_MS - 1, whole.toMs),
    };
    if (config.now() >= config.deadlineMs) {
      return {
        kind: "unresolved_budget",
        reason: "deadline",
        window,
        abrLevel: full.abrLevel,
      };
    }
    const slice = await countWindow(config, window);
    if (slice.kind === "unresolved_budget") return slice;
    count += slice.count;
    if (config.isConclusive?.(slice.count)) {
      if (slice.abrLevel === 1 && window.toMs === whole.toMs)
        return { kind: "full_resolution", count };
      return { kind: "conclusive", count, abrLevel: slice.abrLevel };
    }
    if (slice.abrLevel === ABR_LEVEL_UNKNOWN)
      return { kind: "unresolved_unknown_level", window };
    if (slice.abrLevel > 1)
      return { kind: "unresolved_sampled", window, abrLevel: slice.abrLevel };
  }
  return { kind: "full_resolution", count };
}

async function countWindow(
  config: LogsCountConfig,
  window: Window,
): Promise<{ kind: "count"; count: number; abrLevel: number } | PageLimit> {
  let cursor: string | undefined;
  let count = 0;
  for (let index = 0; index < MAX_PAGES; index++) {
    const body = buildEventQueryBody(
      config,
      window.fromMs,
      window.toMs,
      PAGE_LIMIT,
      cursor,
      config.queryId,
    );
    const page = await readPageResolvingSampling(config, body, window);
    for (const event of page.events) config.assertEvent?.(event);
    count += page.events.length;
    // Test for incomplete evidence only after adding this page to earlier ones.
    if (page.abrLevel !== 1 || page.events.length < PAGE_LIMIT)
      return { kind: "count", count, abrLevel: page.abrLevel };
    if (page.cursor === undefined)
      throw new Error("logs count query returned a full page without a cursor");
    cursor = page.cursor;
  }
  return { kind: "unresolved_budget", reason: "page_limit", window };
}

async function readPageResolvingSampling(
  config: LogsCountConfig,
  body: Record<string, unknown>,
  window: Window,
): Promise<LogsPage> {
  let page = await config.readPage(body);
  for (
    let attempt = 0;
    attempt < DEFAULT_SAMPLING_RETRIES && page.abrLevel > 1;
    attempt++
  ) {
    const delayMs = DEFAULT_SAMPLING_BACKOFF_MS * 2 ** attempt;
    if (config.now() + delayMs >= config.deadlineMs) {
      console.warn(
        "[workers-logs-reader] no budget for another sampled count-page retry",
      );
      break;
    }
    console.warn(
      `[workers-logs-reader] sampled count page [${window.fromMs}..${window.toMs}] (abr_level=${page.abrLevel}), retrying after ${delayMs}ms`,
    );
    await config.sleep(delayMs);
    page = await config.readPage(body);
  }
  return page;
}
