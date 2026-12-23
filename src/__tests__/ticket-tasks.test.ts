import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../worker.js";

const headers = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
  "X-CW-Company-Id": "acme",
  "X-CW-Public-Key": "pub",
  "X-CW-Private-Key": "priv",
  "X-CW-Client-Id": "client-guid",
};

const API = "/v4_6_release/apis/3.0";

interface ToolResult {
  content: { text: string }[];
  isError?: boolean;
}

async function rpc(method: string, params: unknown): Promise<unknown> {
  const response = await worker.fetch(new Request("http://worker.local/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), { AUTH_MODE: "gateway" });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: unknown }).result;
}

async function call(name: string, args: unknown): Promise<ToolResult> {
  return (await rpc("tools/call", { name, arguments: args })) as ToolResult;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("ticket task tools", () => {
  it("advertises the expected annotations", async () => {
    const result = (await rpc("tools/list", {})) as {
      tools: { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[];
    };
    const ann = (name: string) => result.tools.find((t) => t.name === name)?.annotations;
    expect(ann("cw_get_ticket_tasks")).toMatchObject({ readOnlyHint: true });
    expect(ann("cw_add_ticket_task")).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(ann("cw_update_ticket_task")).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("lists service ticket tasks in priority order by default", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse([{ id: 1, notes: "Check backups", closedFlag: false }]));
    vi.stubGlobal("fetch", fetchMock);
    const result = await call("cw_get_ticket_tasks", { ticketId: 42 });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual([{ id: 1, notes: "Check backups", closedFlag: false }]);
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.pathname).toBe(`${API}/service/tickets/42/tasks`);
    expect(url.searchParams.get("orderBy")).toBe("priority asc");
    expect(url.searchParams.get("page")).toBe("1");
    expect(url.searchParams.get("pageSize")).toBe("25");
    expect(fetchMock.mock.calls[0][1].method).toBe("GET");
  });

  it("uses the project path for project tickets", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    await call("cw_get_ticket_tasks", { ticketId: 7, ticketType: "project", conditions: "closedFlag = false" });
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.pathname).toBe(`${API}/project/tickets/7/tasks`);
    expect(url.searchParams.get("conditions")).toBe("closedFlag = false");
  });

  it("places a task after the existing ones when priority is omitted", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse([{ id: 8, priority: 1002 }]))
      .mockResolvedValueOnce(jsonResponse({ id: 9, notes: "Replace toner" }, 201));
    vi.stubGlobal("fetch", fetchMock);
    const result = await call("cw_add_ticket_task", { ticketId: 42, notes: "Replace toner" });
    expect(result.isError).toBeFalsy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const lookup = new URL(fetchMock.mock.calls[0][0]);
    expect(fetchMock.mock.calls[0][1].method).toBe("GET");
    expect(lookup.pathname).toBe(`${API}/service/tickets/42/tasks`);
    expect(lookup.searchParams.get("orderBy")).toBe("priority desc");
    expect(lookup.searchParams.get("pageSize")).toBe("1");
    const [url, init] = fetchMock.mock.calls[1];
    expect(new URL(url).pathname).toBe(`${API}/service/tickets/42/tasks`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ notes: "Replace toner", priority: 1003 });
  });

  it.each([
    ["the ticket has no tasks", [], 1],
    ["the only task was stored with priority 0", [{ id: 8, priority: 0 }], 1],
    ["the last task has the highest priority allowed", [{ id: 8, priority: 2147483647 }], 2147483647],
  ])("sends a valid priority when %s", async (_case, existing, expected) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(existing))
      .mockResolvedValueOnce(jsonResponse({ id: 9 }, 201));
    vi.stubGlobal("fetch", fetchMock);
    await call("cw_add_ticket_task", { ticketId: 7, ticketType: "project", notes: "x" });
    expect(new URL(fetchMock.mock.calls[0][0]).pathname).toBe(`${API}/project/tickets/7/tasks`);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).priority).toBe(expected);
  });

  it("refuses priority 0 on add and update without calling Manage", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const added = await call("cw_add_ticket_task", { ticketId: 42, notes: "x", priority: 0 });
    const updated = await call("cw_update_ticket_task", { ticketId: 42, taskId: 9, priority: 0 });
    expect(added.isError).toBe(true);
    expect(updated.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends priority, closedFlag, resolution and schedule when provided", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: 10 }, 201));
    vi.stubGlobal("fetch", fetchMock);
    await call("cw_add_ticket_task", {
      ticketId: 5,
      ticketType: "project",
      notes: "Rack switch",
      priority: 2,
      closedFlag: true,
      resolution: "Done onsite",
      scheduleId: 77,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(new URL(url).pathname).toBe(`${API}/project/tickets/5/tasks`);
    expect(JSON.parse(init.body)).toEqual({
      notes: "Rack switch",
      priority: 2,
      closedFlag: true,
      resolution: "Done onsite",
      schedule: { id: 77 },
    });
  });

  it("refuses an empty task text without calling Manage", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await call("cw_add_ticket_task", { ticketId: 42, notes: "   " });
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("completes a task with a single replace operation", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: 9, closedFlag: true }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await call("cw_update_ticket_task", { ticketId: 42, taskId: 9, closedFlag: true });
    expect(result.isError).toBeFalsy();
    const [url, init] = fetchMock.mock.calls[0];
    expect(new URL(url).pathname).toBe(`${API}/service/tickets/42/tasks/9`);
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toEqual([{ op: "replace", path: "closedFlag", value: true }]);
  });

  it("patches every field passed, in a fixed order", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: 9 }));
    vi.stubGlobal("fetch", fetchMock);
    await call("cw_update_ticket_task", {
      ticketId: 3,
      taskId: 4,
      ticketType: "project",
      resolution: "Fixed",
      priority: 1,
      notes: "Updated text",
      closedFlag: false,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(new URL(url).pathname).toBe(`${API}/project/tickets/3/tasks/4`);
    expect(JSON.parse(init.body)).toEqual([
      { op: "replace", path: "closedFlag", value: false },
      { op: "replace", path: "notes", value: "Updated text" },
      { op: "replace", path: "priority", value: 1 },
      { op: "replace", path: "resolution", value: "Fixed" },
    ]);
  });

  it("refuses an update with nothing to change without calling Manage", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await call("cw_update_ticket_task", { ticketId: 42, taskId: 9 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Nothing to update");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns a Manage refusal as an error naming the permission", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ message: "forbidden" }, 403)));
    const result = await call("cw_add_ticket_task", { ticketId: 42, notes: "x" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("returned 403");
    expect(result.content[0].text).toContain("Service Tickets");
  });
});
