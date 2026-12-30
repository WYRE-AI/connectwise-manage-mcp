import { describe, it, expect, vi, afterEach } from "vitest";
import { signedWorkerFetch } from "./signed-worker.js";
import { REQUEST_TIMEOUT_MS } from "../api-client.js";
import { TICKET_COUNT_TIMEOUT_MS } from "../tools/tickets.js";

const MCP_HEADERS = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
  "X-CW-Company-Id": "example",
  "X-CW-Public-Key": "pub",
  "X-CW-Private-Key": "priv",
  "X-CW-Client-Id": "client-guid",
};

function fakeResponse(body: unknown, status = 200): Response {
  return {
    ok: status < 400,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

async function callSearch(args: Record<string, unknown>) {
  const res = await signedWorkerFetch(
    new Request("http://worker.local/mcp", {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "cw_search_tickets", arguments: args },
      }),
    }),
    { AUTH_MODE: "gateway" },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  return body.result;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tickets = [{ id: 1, summary: "a" }, { id: 2, summary: "b" }];

describe("cw_search_tickets includeTotalCount", () => {
  it("calls /service/tickets/count with the same conditions and returns {totalCount, tickets}", async () => {
    const fetchMock = vi.fn().mockImplementation((u: string) =>
      Promise.resolve(
        new URL(u).pathname.endsWith("/service/tickets/count")
          ? fakeResponse({ count: 9123 })
          : fakeResponse(tickets),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const cfc = 'caption="Contract Type" AND value="Managed"';
    const result = await callSearch({
      conditions: "dateEntered >= [2026-11-01T00:00:00Z]",
      customFieldConditions: cfc,
      page: 2,
      pageSize: 50,
      orderBy: "id desc",
      fields: "id,summary",
      includeTotalCount: true,
    });
    expect(result?.isError).not.toBe(true);
    expect(JSON.parse(result?.content?.[0]?.text ?? "")).toEqual({ totalCount: 9123, tickets });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const urls = fetchMock.mock.calls.map((c) => new URL((c as [string])[0]));
    const list = urls.find((u) => u.pathname.endsWith("/service/tickets"))!;
    const count = urls.find((u) => u.pathname.endsWith("/service/tickets/count"))!;
    expect(list.searchParams.get("page")).toBe("2");
    expect(list.searchParams.get("pageSize")).toBe("50");
    // The count uses exactly the filters, and nothing page-related.
    expect(count.searchParams.get("conditions")).toBe("dateEntered >= [2026-11-01T00:00:00Z]");
    expect(count.searchParams.get("customFieldConditions")).toBe(cfc);
    expect(count.searchParams.has("page")).toBe(false);
    expect(count.searchParams.has("pageSize")).toBe(false);
    expect(count.searchParams.has("fields")).toBe(false);
    expect(count.searchParams.has("orderBy")).toBe(false);
  });

  it("keeps the bare array and makes one call when includeTotalCount is not set", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(tickets));
    vi.stubGlobal("fetch", fetchMock);
    const result = await callSearch({ conditions: "closedFlag = false" });
    expect(result?.content?.[0]?.text).toBe(JSON.stringify(tickets));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    const off = await callSearch({ includeTotalCount: false });
    expect(off?.content?.[0]?.text).toBe(JSON.stringify(tickets));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still returns the page with totalCount null when the count call fails", async () => {
    const fetchMock = vi.fn().mockImplementation((u: string) =>
      Promise.resolve(
        new URL(u).pathname.endsWith("/service/tickets/count")
          ? fakeResponse({ code: "Boom" }, 500)
          : fakeResponse(tickets),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await callSearch({ includeTotalCount: true });
    expect(result?.isError).not.toBe(true);
    const body = JSON.parse(result?.content?.[0]?.text ?? "");
    expect(body.tickets).toEqual(tickets);
    expect(body.totalCount).toBeNull();
    expect(body.totalCountError).toMatch(/^HTTP 500 \(reference /);
  });

  it("returns totalCount null when the count response has no numeric count", async () => {
    const fetchMock = vi.fn().mockImplementation((u: string) =>
      Promise.resolve(
        new URL(u).pathname.endsWith("/service/tickets/count")
          ? fakeResponse({ count: "many" })
          : fakeResponse(tickets),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await callSearch({ includeTotalCount: true });
    const body = JSON.parse(result?.content?.[0]?.text ?? "");
    expect(body.totalCount).toBeNull();
    expect(body.totalCountError).toBe("unexpected response");
  });

  it.each([401, 403, 500])("shows the vendor status %i in totalCountError and still returns the page", async (status) => {
    const fetchMock = vi.fn().mockImplementation((u: string) =>
      Promise.resolve(
        new URL(u).pathname.endsWith("/service/tickets/count")
          ? fakeResponse({ code: "Nope", message: "denied" }, status)
          : fakeResponse(tickets),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await callSearch({ includeTotalCount: true });
    expect(result?.isError).not.toBe(true);
    const body = JSON.parse(result?.content?.[0]?.text ?? "");
    expect(body.tickets).toEqual(tickets);
    expect(body.totalCount).toBeNull();
    expect(body.totalCountError).toContain(`HTTP ${status}`);
  });

  it("omits totalCountError when the count succeeds", async () => {
    const fetchMock = vi.fn().mockImplementation((u: string) =>
      Promise.resolve(
        new URL(u).pathname.endsWith("/service/tickets/count") ? fakeResponse({ count: 7 }) : fakeResponse(tickets),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const body = JSON.parse((await callSearch({ includeTotalCount: true }))?.content?.[0]?.text ?? "");
    expect(body.totalCount).toBe(7);
    expect("totalCountError" in body).toBe(false);
  });

  it("gives the count its own short timeout and returns the page with totalCountError 'timeout' when it stalls", async () => {
    expect(TICKET_COUNT_TIMEOUT_MS).toBe(5_000);
    const timeouts: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    // Keep the production value visible to the assertion, but shorten the wait.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      return realTimeout(ms === TICKET_COUNT_TIMEOUT_MS ? 30 : ms);
    });
    const fetchMock = vi.fn().mockImplementation((u: string, init?: RequestInit) => {
      if (new URL(u).pathname.endsWith("/service/tickets/count")) {
        // A stalled vendor call: settles only when the request's signal aborts.
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      }
      return Promise.resolve(fakeResponse(tickets));
    });
    vi.stubGlobal("fetch", fetchMock);
    const started = Date.now();
    const result = await callSearch({ includeTotalCount: true });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(timeouts).toContain(TICKET_COUNT_TIMEOUT_MS);
    expect(timeouts).toContain(REQUEST_TIMEOUT_MS); // the page keeps the long timeout
    expect(result?.isError).not.toBe(true);
    const body = JSON.parse(result?.content?.[0]?.text ?? "");
    expect(body).toEqual({ totalCount: null, totalCountError: "timeout", tickets });
  });

  it("starts the count request while the page request is still open", async () => {
    let releasePage!: (r: Response) => void;
    const pageHeld = new Promise<Response>((resolve) => {
      releasePage = resolve;
    });
    let pageResolved = false;
    let markCountStarted!: (pageWasResolved: boolean) => void;
    const countStarted = new Promise<boolean>((resolve) => {
      markCountStarted = resolve;
    });
    const fetchMock = vi.fn().mockImplementation((u: string) => {
      if (new URL(u).pathname.endsWith("/service/tickets/count")) {
        markCountStarted(pageResolved);
        return Promise.resolve(fakeResponse({ count: 2 }));
      }
      return pageHeld.then((r) => {
        pageResolved = true;
        return r;
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const call = callSearch({ includeTotalCount: true });
    // Resolves only if the count request is sent; a count that waited for the
    // page would never start, because the page is held open until below.
    expect(await countStarted).toBe(false);
    releasePage(fakeResponse(tickets));
    const body = JSON.parse((await call)?.content?.[0]?.text ?? "");
    expect(body).toEqual({ totalCount: 2, tickets });
  });

  it("returns an error (no partial result) when the ticket search itself fails", async () => {
    const fetchMock = vi.fn().mockImplementation((u: string) =>
      Promise.resolve(
        new URL(u).pathname.endsWith("/service/tickets/count")
          ? fakeResponse({ count: 5 })
          : fakeResponse({ code: "Boom" }, 500),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await callSearch({ includeTotalCount: true });
    expect(result?.isError).toBe(true);
  });
});
