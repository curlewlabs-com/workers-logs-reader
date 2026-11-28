import { expect, test } from "bun:test";
import {
  interpretQueryResponse,
  queryLogEventCount,
  type LogsCountConfig,
} from "./index";
import {
  clockedSleep,
  jsonResponse,
  pageResponse,
  pageResponseNoStats,
} from "./test-fixtures";

const window = { fromMs: 1000, toMs: 701_000 };
const fullPage = Array.from({ length: 100 }, (_, index) => `event-${index}`);
const positive = { isConclusive: (count: number) => count > 0 };

function script(...pages: Response[]) {
  const clock = clockedSleep();
  const requests: Record<string, unknown>[] = [];
  const config = {
    ...window,
    deadlineMs: 100_000,
    ...clock,
    async readPage(body) {
      const page = pages[requests.length];
      requests.push(body);
      if (!page) throw new Error("unexpected extra request");
      return interpretQueryResponse(await page.json());
    },
  } satisfies LogsCountConfig;
  return { config, requests, clock };
}

const sampled = () => pageResponse([], 4);
const sampledWindow = () => [sampled(), sampled(), sampled()];

test("retries a sampled page before counting and carries scope and cursor through retries", async () => {
  const { config, requests, clock } = script(
    pageResponse(fullPage),
    pageResponse(["discarded"], 4),
    pageResponse(["retained", "also-retained"]),
  );
  const filters = [{ key: "$metadata.service", value: "example" }];
  const result = await queryLogEventCount({
    ...config,
    ...positive,
    needle: "ready",
    filters,
    assertEvent: (event) =>
      expect(event).not.toMatchObject({ $metadata: { id: "discarded" } }),
  });
  expect(result).toEqual({ kind: "full_resolution", count: 102 });
  expect(clock.delays).toEqual([5000]);
  expect(requests[1]).toEqual(requests[2]);
  expect(requests[2]).toMatchObject({
    limit: 100,
    offset: "event-99",
    offsetDirection: "next",
    parameters: {
      needle: { value: "ready", isRegex: false, matchCase: true },
      filterCombination: "and",
      filters: [{ ...filters[0], operation: "eq", type: "string" }],
    },
  });
});

test.each([4, -1])(
  "the first incomplete page at level %s preserves earlier full pages",
  async (level) => {
    const incomplete =
      level === 4 ? sampledWindow() : [pageResponseNoStats([])];
    const { config, requests } = script(pageResponse(fullPage), ...incomplete);
    expect(await queryLogEventCount({ ...config, ...positive })).toEqual({
      kind: "conclusive",
      count: 100,
      abrLevel: level,
    });
    expect(requests).toHaveLength(1 + incomplete.length);
  },
);

test("unknown level without evidence refuses without another page or any narrowing", async () => {
  const { config, requests } = script(pageResponseNoStats([]));
  expect(await queryLogEventCount({ ...config, ...positive })).toEqual({
    kind: "unresolved_unknown_level",
    window,
  });
  expect(requests).toHaveLength(1);
});

test.each([
  ["unresolved_sampled", sampledWindow()],
  ["unresolved_unknown_level", [pageResponseNoStats([])]],
  ["conclusive", [pageResponse(["hit"])]],
] as const)(
  "narrowing past ten minutes goes to minutes and stops at the first %s slice",
  async (kind, slice) => {
    const { config, requests } = script(
      ...sampledWindow(),
      ...slice,
      pageResponse(["later"]),
    );
    expect((await queryLogEventCount({ ...config, ...positive })).kind).toBe(
      kind,
    );
    expect(requests.slice(3).map(({ timeframe }) => timeframe)).toEqual(
      Array.from({ length: slice.length }, () => ({ from: 1000, to: 60_999 })),
    );
  },
);

test("narrowed reads keep disjoint inclusive endpoints and accumulate full-resolution slices", async () => {
  const { config, requests } = script(
    ...sampledWindow(),
    pageResponse(["first"]),
    pageResponse(["end"]),
  );
  expect(await queryLogEventCount({ ...config, toMs: 61_001 })).toEqual({
    kind: "full_resolution",
    count: 2,
  });
  expect(requests.slice(3).map(({ timeframe }) => timeframe)).toEqual([
    { from: 1000, to: 60_999 },
    { from: 61_000, to: 61_001 },
  ]);
});

test("a point-width tail keeps the transport refusal", async () => {
  const { config, requests } = script(
    ...sampledWindow(),
    pageResponse([]),
    jsonResponse({
      success: false,
      errors: [{ message: "from must be earlier than to" }],
    }),
  );
  await expect(queryLogEventCount({ ...config, toMs: 61_000 })).rejects.toThrow(
    "from must be earlier than to",
  );
  expect(requests.at(-1)?.timeframe).toEqual({ from: 61_000, to: 61_000 });
});

test("early narrowed evidence includes preceding full-resolution slices", async () => {
  const { config, requests } = script(
    ...sampledWindow(),
    pageResponse(["earlier"]),
    pageResponse(["also-earlier"]),
    pageResponse(["hit-1", "hit-2"]),
    pageResponse(["later"]),
  );
  expect(
    await queryLogEventCount({
      ...config,
      isConclusive: (count) => count >= 2,
    }),
  ).toEqual({ kind: "conclusive", count: 4, abrLevel: 1 });
  expect(requests).toHaveLength(6);
});

test("each narrower window can use its own page budget", async () => {
  const fullPages = Array.from({ length: 19 }, (_, number) =>
    pageResponse(fullPage.map((id) => `page-${number}-${id}`)),
  );
  const { config, requests } = script(
    ...sampledWindow(),
    pageResponse(["first-slice"]),
    ...fullPages,
    pageResponse(["end"]),
  );
  expect(await queryLogEventCount({ ...config, toMs: 120_999 })).toEqual({
    kind: "full_resolution",
    count: 1902,
  });
  expect(requests).toHaveLength(24);
});

test("a missing cursor refuses and a continuing full page consumes the page budget", async () => {
  const missing = jsonResponse({
    success: true,
    result: { events: { events: fullPage }, statistics: { abr_level: 1 } },
  });
  await expect(queryLogEventCount(script(missing).config)).rejects.toThrow(
    "without a cursor",
  );

  const { config, requests } = script(
    ...Array.from({ length: 20 }, () => pageResponse(fullPage)),
  );
  expect(await queryLogEventCount(config)).toEqual({
    kind: "unresolved_budget",
    reason: "page_limit",
    window,
  });
  expect(requests).toHaveLength(20);
});

test.each([1, 4, -1])(
  "a rejected event cannot contribute evidence at level %s",
  async (level) => {
    const pages =
      level === 4
        ? Array.from({ length: 3 }, () => pageResponse(["foreign"], level))
        : [
            level === 1
              ? pageResponse(["foreign"])
              : pageResponseNoStats(["foreign"]),
          ];
    const { config, requests } = script(...pages);
    await expect(
      queryLogEventCount({
        ...config,
        ...positive,
        assertEvent: () => {
          throw new Error("unexpected event");
        },
      }),
    ).rejects.toThrow("unexpected event");
    expect(requests).toHaveLength(pages.length);
  },
);

test("the deadline stops new slices and sampling sleeps, while base requests still finish", async () => {
  const late = script(pageResponse([]));
  expect(await queryLogEventCount({ ...late.config, deadlineMs: 0 })).toEqual({
    kind: "full_resolution",
    count: 0,
  });

  const expired = script(sampled());
  expect(
    await queryLogEventCount({ ...expired.config, deadlineMs: 0 }),
  ).toMatchObject({
    kind: "unresolved_budget",
    reason: "deadline",
  });
  expect(expired.requests).toHaveLength(1);
  expect(expired.clock.delays).toEqual([]);

  const retry = script(sampled(), pageResponse(["hit"]));
  expect(
    await queryLogEventCount({
      ...retry.config,
      ...clockedSleep(0, 1000),
      deadlineMs: 5500,
    }),
  ).toEqual({ kind: "full_resolution", count: 1 });
  expect(retry.requests).toHaveLength(2);
});
