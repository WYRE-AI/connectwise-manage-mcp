import { describe, it, expect, vi, afterEach } from "vitest";

// The gateway hostname check, controllable per call: each call takes the next
// behavior off the queue (default: pass at once).
const checkBehaviors: Array<"pass" | "stall"> = [];
vi.mock("../url-guard.js", () => ({
  assertSafeGatewayUrl: vi.fn(() =>
    checkBehaviors.shift() === "stall" ? new Promise<void>(() => undefined) : Promise.resolve(),
  ),
}));

const { CwManageClient, REQUEST_TIMEOUT_MS } = await import("../api-client.js");
const { TICKET_COUNT_TIMEOUT_MS } = await import("../tools/tickets.js");
const { signedWorkerFetch } = await import("./signed-worker.js");

function fakeResponse(body: unknown, status = 200): Response {
  return {
    ok: status < 400,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

/** Shorten only the count budget so a stalled check times out fast; record every timeout asked for. */
function shortenCountBudget(): number[] {
  const asked: number[] = [];
  const real = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    asked.push(ms);
    return real(ms === TICKET_COUNT_TIMEOUT_MS ? 20 : ms);
  });
  return asked;
}

afterEach(() => {
  checkBehaviors.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const gatewayClient = () =>
  new CwManageClient({
    baseUrl: "https://cw.example.com",
    companyId: "example",
    publicKey: "pub",
    privateKey: "priv",
    clientId: "client-guid",
    untrustedBaseUrl: true,
  });

describe("count budget covers the gateway hostname check", () => {
  it("a stalled hostname check times out within the count budget and never fetches", async () => {
    shortenCountBudget();
    checkBehaviors.push("stall");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      gatewayClient().get("/service/tickets/count", {}, { timeoutMs: TICKET_COUNT_TIMEOUT_MS }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the same budget signal for the fetch once the check passes", async () => {
    const asked = shortenCountBudget();
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse({ count: 3 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      gatewayClient().get<{ count: number }>("/service/tickets/count", {}, { timeoutMs: TICKET_COUNT_TIMEOUT_MS }),
    ).resolves.toEqual({ count: 3 });
    // One budget for the whole call, not a second timer started after the check.
    expect(asked.filter((ms) => ms === TICKET_COUNT_TIMEOUT_MS)).toHaveLength(1);
    expect(asked).not.toContain(REQUEST_TIMEOUT_MS);
  });

  it("a request without timeoutMs keeps the REQUEST_TIMEOUT_MS fetch timeout", async () => {
    const asked = shortenCountBudget();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fakeResponse([])));
    await gatewayClient().get("/service/tickets");
    expect(asked).toEqual([REQUEST_TIMEOUT_MS]);
  });

  it("cw_search_tickets returns the page with totalCountError 'timeout' when only the count's hostname check stalls", async () => {
    shortenCountBudget();
    // The page request is created first, so its check runs first.
    checkBehaviors.push("pass", "stall");
    const tickets = [{ id: 1, summary: "a" }];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((u: string) =>
        Promise.resolve(
          new URL(u).pathname.endsWith("/service/tickets/count") ? fakeResponse({ count: 1 }) : fakeResponse(tickets),
        ),
      ),
    );
    const res = await signedWorkerFetch(
      new Request("http://worker.local/mcp", {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "X-CW-Company-Id": "example",
          "X-CW-Public-Key": "pub",
          "X-CW-Private-Key": "priv",
          "X-CW-Client-Id": "client-guid",
          "X-CW-Url": "https://cw.example.com",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "cw_search_tickets", arguments: { includeTotalCount: true } },
        }),
      }),
      { AUTH_MODE: "gateway" },
    );
    const body = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    expect(body.result?.isError).not.toBe(true);
    expect(JSON.parse(body.result?.content?.[0]?.text ?? "")).toEqual({
      totalCount: null,
      totalCountError: "timeout",
      tickets,
    });
  });
});
