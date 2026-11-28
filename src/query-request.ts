// Sends Workers Observability event-page requests within the read's retry budget.
//
// Reissuing a failed page request here keeps transport failures out of the sampling ladder.
// Request retries share the healing deadline to keep an outage from spending the caller's
// time on backoff that cannot lead to another attempt.

import { buildEventQueryBody } from "./event-query";
import { isCloudflareFirstHitFlake, safeReadText } from "./failure";
import type { TunedConfig } from "./query-client";
import { interpretQueryResponse } from "./response";

// Transient-failure retry - the lowest rung, below the sampling ladder. A single page fetch
// that fails outright (rather than returning a downsampled page) is re-issued a few times with
// exponential backoff on the theory that the control plane hiccupped, not that the query is wrong.
// Deliberately more generous than the sampling retry (more attempts): losing a whole day's read
// to one blip costs more than a minute of backoff, and the query is a read-only idempotent keyset
// pull, so re-issuing is free of correctness risk. Still doubly bounded - this attempt count AND the
// shared healDeadlineMs - so a sustained outage fails the read inside the caller's time limit,
// never hangs. 2s, 4s, 8s, 16s, 32s at the defaults (~62s of backoff across the default retry count).
const DEFAULT_TRANSIENT_RETRIES = 5;
const DEFAULT_TRANSIENT_BACKOFF_MS = 2000;

// HTTP statuses that are transient control-plane blips on this idempotent query, worth re-issuing:
// 429 (rate-limited) and every 5xx, Cloudflare's own 52x edge errors included. Every OTHER
// non-2xx - 400/401/403/404 etc. - is a definitive verdict (bad token, missing scope, wrong URL)
// that a retry cannot fix and must surface at once. 401 in particular is left to the
// first-hit-flake retry (isCloudflareFirstHitFlake), which owns the run's opening auth wobble.
function isTransientStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

// A non-OK HTTP response, carrying the numeric status so the transient-retry layer can classify it
// without re-parsing the thrown message. The message keeps the same `logs query HTTP <status>` shape
// the first-hit-flake matcher and the tests read.
class LogsQueryHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "LogsQueryHttpError";
  }
}

// A transport-layer failure: the fetch itself rejected (connection reset/refused, DNS blip, TLS or
// socket timeout) or a 2xx body could not be read/decoded (a truncated/garbled stream). No
// well-formed HTTP response came back, so - unlike a 4xx status - there is no server verdict to
// honor; on an idempotent keyset query every such failure is a retry candidate.
class LogsQueryTransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LogsQueryTransportError";
  }
}

// True once the run has spent its wall-clock budget for HEALING adaptive sampling (retry
// backoff + narrowing fan-out), or will have spent it `afterMs` from now - the end of a wait a
// retry is about to start. Every heal or retry request asks first, so none goes out past the
// deadline: the sampled data is accepted as incomplete, and the caller still gets the read back
// inside its own time limit instead of being killed mid-fan-out. Only bounds heal attempts - the
// base per-chunk traversal is never gated on it, so no events are dropped. now/healDeadlineMs
// are required (see LogsQueryConfig), so there is no half-configured or time-blind state; tests
// pass an Infinity deadline for unbounded healing.
export function pastHealDeadline(config: TunedConfig, afterMs = 0): boolean {
  return config.now() + afterMs >= config.healDeadlineMs;
}

export async function fetchPageWithFirstHitRetry(
  config: TunedConfig,
  fromMs: number,
  toMs: number,
  pageLimit: number,
  cursor: string | undefined,
): Promise<ReturnType<typeof interpretQueryResponse>> {
  try {
    return await fetchPage(config, fromMs, toMs, pageLimit, cursor);
  } catch (err) {
    if (!isCloudflareFirstHitFlake(err) || pastHealDeadline(config)) {
      throw err;
    }
    console.warn(
      `[workers-logs-reader] query first-hit Cloudflare flake - retrying once: ${failureClass(err)}`,
    );
    return await fetchPage(config, fromMs, toMs, pageLimit, cursor);
  }
}

// What a retried failure was, for the warning: its HTTP status or its kind, never its
// message. A failed response's body, which the thrown error carries in full, can echo
// the query and its needle, and a warning goes to the caller's log whether or not the
// caller ever handles the error.
function failureClass(err: unknown): string {
  if (err instanceof LogsQueryHttpError) {
    return `HTTP ${err.status}`;
  }
  if (err instanceof LogsQueryTransportError) {
    return "no response, or a body that could not be read";
  }
  return err instanceof Error ? err.name : "unknown failure";
}

// True when `err` is a transient control-plane failure worth re-issuing on this idempotent query:
// a transport error (no response at all), or an HTTP status in the transient allowlist. A
// non-transient HTTP status (4xx but 429) or any other thrown error - an envelope success=false or a
// shape error from interpretQueryResponse - is a definitive verdict and returns false so it fails loud.
function isTransientQueryError(err: unknown): boolean {
  if (err instanceof LogsQueryTransportError) {
    return true;
  }
  if (err instanceof LogsQueryHttpError) {
    return isTransientStatus(err.status);
  }
  return false;
}

// Fetch one page, re-issuing it on a transient control-plane failure (see isTransientQueryError)
// with exponential backoff - the lowest retry rung, below fetchPageResolvingSampling's abr_level
// retry. Bounded by transientRetries AND healDeadlineMs: past either, the last error is rethrown so
// the run fails (a failed fetch, unlike a sampled page, leaves no page result to keep; the outer
// traversal can still preserve completed chunks). The deadline is asked before the backoff sleep,
// of the moment the retry would be sent, so no backoff starts that ends past it, and again after
// the sleep, so a late timer sends nothing past it either. Every page fetch in the run flows
// through here - page 0 (under the first-hit wrapper), sampling re-fetches, and narrowing
// sub-windows alike - so the whole fan-out inherits transient resilience uniformly.
export async function fetchPage(
  config: TunedConfig,
  fromMs: number,
  toMs: number,
  pageLimit: number,
  cursor: string | undefined,
): Promise<ReturnType<typeof interpretQueryResponse>> {
  const retries = config.transientRetries ?? DEFAULT_TRANSIENT_RETRIES;
  const backoffMs = config.transientBackoffMs ?? DEFAULT_TRANSIENT_BACKOFF_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchPageOnce(config, fromMs, toMs, pageLimit, cursor);
    } catch (err) {
      const delayMs = backoffMs * 2 ** attempt;
      if (
        !isTransientQueryError(err) ||
        attempt >= retries ||
        pastHealDeadline(config, delayMs)
      ) {
        throw err;
      }
      console.warn(
        `[workers-logs-reader] query transient failure on window [${fromMs}..${toMs}] - ` +
          `retry ${attempt + 1}/${retries} after ${delayMs}ms backoff: ${failureClass(err)}`,
      );
      await config.sleep(delayMs);
      if (pastHealDeadline(config)) {
        throw err;
      }
    }
  }
}

async function fetchPageOnce(
  config: TunedConfig,
  fromMs: number,
  toMs: number,
  pageLimit: number,
  cursor: string | undefined,
): Promise<ReturnType<typeof interpretQueryResponse>> {
  const url =
    `https://api.cloudflare.com/client/v4/accounts/${config.accountId}` +
    `/workers/observability/telemetry/query`;
  const body = buildEventQueryBody(
    config,
    fromMs,
    toMs,
    pageLimit,
    cursor || undefined,
  );
  let response: Response;
  try {
    response = await config.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    // The fetch never produced a response (connection reset/refused, DNS blip, TLS/socket timeout).
    // Tag it transport-class so the retry layer can re-issue this idempotent query.
    throw new LogsQueryTransportError(
      `logs query request failed - ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (!response.ok) {
    const text = await safeReadText(response);
    throw new LogsQueryHttpError(
      response.status,
      `logs query HTTP ${response.status} ${response.statusText} - ${text}`,
    );
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch (err) {
    // A 2xx whose body could not be read or JSON-decoded is a truncated/garbled stream - a
    // transport-class blip, not a stable API verdict - so it joins the transient-retry set rather
    // than failing the run outright.
    throw new LogsQueryTransportError(
      `logs query response body unreadable - ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  return interpretQueryResponse(json);
}
