import { describe, it, expect, vi, afterEach } from "vitest";
import { signedWorkerFetch } from "./signed-worker.js";
import { REQUEST_TIMEOUT_MS } from "../api-client.js";

const MCP_HEADERS = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
  "X-CW-Company-Id": "example",
  "X-CW-Public-Key": "pub",
  "X-CW-Private-Key": "priv",
  "X-CW-Client-Id": "client-guid",
};

function fakeResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

async function mcp(body: unknown): Promise<unknown> {
  const res = await signedWorkerFetch(
    new Request("http://worker.local/mcp", {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(body),
    }),
    { AUTH_MODE: "gateway" },
  );
  expect(res.status).toBe(200);
  return res.json();
}

afterEach(() => vi.unstubAllGlobals());

describe("cw_search_tickets fields and compact JSON", () => {
  it("passes fields through to ConnectWise and returns compact JSON", async () => {
    const tickets = [{ id: 1, summary: "a" }, { id: 2, summary: "b" }];
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(tickets));
    vi.stubGlobal("fetch", fetchMock);

    const body = (await mcp({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "cw_search_tickets",
        arguments: { fields: "id,summary,status/name", pageSize: 10 },
      },
    })) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };

    expect(body.result?.isError).not.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL((fetchMock.mock.calls[0] as [string])[0]);
    expect(url.pathname.endsWith("/service/tickets")).toBe(true);
    expect(url.searchParams.get("fields")).toBe("id,summary,status/name");
    expect(url.searchParams.get("pageSize")).toBe("10");
    const text = body.result?.content?.[0]?.text ?? "";
    expect(text).toBe(JSON.stringify(tickets));
    expect(text).not.toContain("\n  ");
  });

  it("omits fields when the caller does not send them", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    await mcp({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "cw_search_tickets", arguments: {} },
    });
    const url = new URL((fetchMock.mock.calls[0] as [string])[0]);
    expect(url.searchParams.has("fields")).toBe(false);
  });

  it("gives the Manage client a 55 second timeout", () => {
    expect(REQUEST_TIMEOUT_MS).toBe(55_000);
  });
});
