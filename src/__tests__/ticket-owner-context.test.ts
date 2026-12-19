// All ticket ids, references, names and summaries here are fictitious test values.
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../worker.js";
import { dedupeTerms, mentionsReference } from "../tools/ticket-owner-context.js";

const headers = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
  "X-CW-Company-Id": "acme",
  "X-CW-Public-Key": "pub",
  "X-CW-Private-Key": "priv",
  "X-CW-Client-Id": "client-guid",
};

interface ToolResult {
  content: { text: string }[];
  isError?: boolean;
}

async function mcp<T = ToolResult>(method: string, params: unknown): Promise<{ result: T }> {
  const response = await worker.fetch(new Request("http://worker.local/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), { AUTH_MODE: "gateway" });
  expect(response.status).toBe(200);
  return await response.json() as { result: T };
}

async function call(args: unknown): Promise<ToolResult> {
  return (await mcp("tools/call", { name: "cw_find_ticket_owner_context", arguments: args })).result;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const API = "/v4_6_release/apis/3.0";
const FAKE_OWNER = { id: 42, identifier: "ptester", name: "Pat Tester" };

const unownedExact = [
  { id: 900101, summary: "Vendor case CASE-TEST-0001 follow-up", status: { name: "New" }, board: { name: "Help Desk" }, owner: null, dateEntered: "2026-11-20T10:00:00Z" },
  { id: 900102, summary: "CASE-TEST-0001 duplicate email", status: { name: "New" }, board: { name: "Triage" }, dateEntered: "2026-11-21T10:00:00Z" },
];
const relatedA = { id: 800201, summary: "ExampleVendor AP offline", status: { name: "In Progress" }, board: { name: "Help Desk" }, company: { name: "Example Co" }, owner: FAKE_OWNER, dateEntered: "2026-11-18T09:00:00Z" };
const relatedB = { id: 800202, summary: "ExampleNet switch firmware", status: { name: "New" }, board: { name: "Help Desk" }, owner: null, dateEntered: "2026-11-19T09:00:00Z" };

type Route = (url: URL) => Response | Promise<Response>;

function routedFetch(route: Route) {
  const fn = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return route(url);
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

function urls(fn: ReturnType<typeof routedFetch>): URL[] {
  return fn.mock.calls.map(([input]) => new URL(String(input)));
}

afterEach(() => vi.unstubAllGlobals());

describe("cw_find_ticket_owner_context", () => {
  it("is registered as a read-only tool with bounded inputs", async () => {
    const { result } = await mcp<{ tools: { name: string; annotations?: { readOnlyHint?: boolean }; inputSchema: { required: string[]; properties: Record<string, { maxItems?: number; maximum?: number }> } }[] }>("tools/list", {});
    const tool = result.tools.find((t) => t.name === "cw_find_ticket_owner_context")!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.inputSchema.required).toEqual(["reference"]);
    expect(tool.inputSchema.properties.terms.maxItems).toBe(6);
    expect(tool.inputSchema.properties.days.maximum).toBe(90);
    expect(tool.inputSchema.properties.maxRelated.maximum).toBe(25);
    expect(tool.inputSchema.properties.auditTickets.maximum).toBe(5);
  });

  it("searches related tickets by every alias when the exact ticket has no owner, and never assigns the related owner to it", async () => {
    const fetchMock = routedFetch((url) => {
      if (url.pathname === `${API}/service/tickets`) {
        const c = url.searchParams.get("conditions") ?? "";
        if (c.includes("CASE-TEST-0001")) return json(unownedExact);
        if (c.includes('"ExampleVendor"')) return json([relatedA]);
        if (c.includes('"ExampleNet"')) return json([relatedB, relatedA]);
        return json([]);
      }
      if (url.pathname === `${API}/system/audittrail`) {
        return json([
          { text: "Status changed from New to In Progress", enteredBy: "ptester", enteredDate: "2026-11-18T10:00:00Z", auditSubType: "Status" },
          { text: "Owner changed to ptester", enteredBy: "admin1", enteredDate: "2026-11-18T09:05:00Z", auditSubType: "Owner" },
        ]);
      }
      return json({}, 404);
    });

    const result = await call({ reference: "CASE-TEST-0001", terms: ["ExampleVendor", "ExampleNet", "examplevendor"], days: 14, auditTickets: 3 });
    expect(result.isError).not.toBe(true);
    const out = JSON.parse(result.content[0].text);

    expect(out.exact.ownerStatus).toBe("no_owner_recorded");
    expect(out.exact.ownerEvidence).toEqual([]);
    expect(out.exact.tickets.map((t: { id: number }) => t.id)).toEqual([900101, 900102]);
    expect(out.exact.tickets.every((t: { owner: unknown }) => t.owner === null)).toBe(true);

    // Deduplicated by id, strongest (most matched terms) first, owner kept on the related ticket only.
    expect(out.relatedTickets.map((t: { id: number }) => t.id)).toEqual([800201, 800202]);
    expect(out.relatedTickets[0]).toMatchObject({ relation: "related_not_exact", owner: FAKE_OWNER, matchedTerms: ["ExampleVendor", "ExampleNet"], board: "Help Desk", status: "In Progress" });
    expect(out.interpretation).toMatch(/not evidence of who owns the exact reference/);

    // Case-insensitive duplicate term dropped; window and caps stated.
    expect(out.scope.relatedSearch).toMatchObject({ ran: true, terms: ["ExampleVendor", "ExampleNet"], days: 14, maxRelated: 10 });
    expect(out.scope.complete).toBe(true);

    // Audit trail filtered to assignment entries, exact tickets first.
    expect(out.scope.auditChecked).toEqual([900101, 900102, 800201]);
    expect(out.exact.tickets[0].assignmentHistory.entries).toEqual([
      { text: "Owner changed to ptester", enteredBy: "admin1", enteredDate: "2026-11-18T09:05:00Z", auditSubType: "Owner" },
    ]);
    expect(out.relatedTickets[1].assignmentHistory.status).toBe("not_checked");

    const ticketSearches = urls(fetchMock).filter((u) => u.pathname === `${API}/service/tickets`);
    expect(ticketSearches).toHaveLength(3);
    for (const u of ticketSearches.slice(1)) {
      expect(u.searchParams.get("conditions")).toMatch(/and dateEntered >= \[\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\]$/);
      expect(u.searchParams.get("pageSize")).toBe("13"); // maxRelated + exact tickets + 1
    }
    const audits = urls(fetchMock).filter((u) => u.pathname === `${API}/system/audittrail`);
    expect(audits[0].searchParams.get("pageSize")).toBe("1000");
    expect(audits.map((u) => [u.searchParams.get("type"), u.searchParams.get("id")])).toEqual([
      ["Ticket", "900101"], ["Ticket", "900102"], ["Ticket", "800201"],
    ]);
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("reports the live owner of a numeric exact ticket and skips the related search in auto mode", async () => {
    const fetchMock = routedFetch((url) => {
      if (url.pathname === `${API}/service/tickets/900300`) return json({ id: 900300, summary: "Printer jam", owner: FAKE_OWNER });
      if (url.pathname === `${API}/service/tickets`) return json([]);
      if (url.pathname === `${API}/system/audittrail`) return json([]);
      return json({}, 404);
    });
    const out = JSON.parse((await call({ reference: "900300", terms: ["ExampleVendor"] })).content[0].text);
    expect(out.exact.ownerStatus).toBe("owner_recorded");
    expect(out.exact.ownerEvidence).toEqual([{ ticketId: 900300, owner: FAKE_OWNER, source: "ticket.owner (live)" }]);
    expect(out.exact.tickets[0].matchedBy).toEqual(["ticket id"]);
    expect(out.relatedTickets).toEqual([]);
    expect(out.scope.relatedSearch).toEqual({ ran: false, reason: "exact ticket has a recorded owner" });
    expect(urls(fetchMock).filter((u) => u.pathname === `${API}/service/tickets`)).toHaveLength(1);
  });

  it("treats a 404 numeric lookup as not found, applies board/company filters, caps results and flags truncation", async () => {
    const many = Array.from({ length: 11 }, (_, i) => ({ id: 700000 + i, summary: `ExampleVendor item ${i}`, dateEntered: `2026-11-${String(10 + i).padStart(2, "0")}T00:00:00Z` }));
    const fetchMock = routedFetch((url) => {
      if (url.pathname === `${API}/service/tickets/123456`) return json({ message: "not found" }, 404);
      if (url.pathname === `${API}/service/tickets`) {
        const c = url.searchParams.get("conditions") ?? "";
        return json(c.includes("ExampleVendor") ? many : []);
      }
      return json([]);
    });
    const out = JSON.parse((await call({ reference: "123456", terms: ["ExampleVendor"], maxRelated: 10, boardId: 5, companyId: 7, auditTickets: 0 })).content[0].text);
    expect(out.exact.ownerStatus).toBe("no_exact_ticket_found");
    expect(out.relatedTickets).toHaveLength(10);
    expect(out.relatedTickets[0].owner).toBeNull();
    expect(out.scope.truncated).toBe(true);
    expect(out.scope.complete).toBe(false);
    expect(out.scope.failures).toEqual([]);
    expect(out.scope.auditChecked).toEqual([]);
    const related = urls(fetchMock).find((u) => (u.searchParams.get("conditions") ?? "").includes("ExampleVendor"))!;
    expect(related.searchParams.get("conditions")).toContain("and board/id = 5 and company/id = 7");
    expect(urls(fetchMock).some((u) => u.pathname === `${API}/system/audittrail`)).toBe(false);
  });

  it("falls back to a summary-only exact search when externalXRef is refused, and reports audit/search failures without failing", async () => {
    const fetchMock = routedFetch((url) => {
      if (url.pathname === `${API}/service/tickets`) {
        const c = url.searchParams.get("conditions") ?? "";
        if (c.includes("externalXRef")) return json({ code: "InvalidObject", message: "Invalid condition" }, 400);
        if (c.includes("REF-TEST-77")) return json([{ ...unownedExact[0], summary: "Vendor RMA REF-TEST-77" }]);
        return json({ message: "boom" }, 500);
      }
      if (url.pathname === `${API}/system/audittrail`) return json({ code: "Forbidden", message: "no permission" }, 403);
      return json({}, 404);
    });
    const result = await call({ reference: "REF-TEST-77", terms: ["ExampleVendor"] });
    expect(result.isError).not.toBe(true);
    const out = JSON.parse(result.content[0].text);
    expect(out.exact.tickets.map((t: { id: number }) => t.id)).toEqual([900101]);
    expect(out.exact.tickets[0].matchedBy).toEqual(["summary contains reference"]);
    expect(out.exact.tickets[0].assignmentHistory.status).toBe("unavailable");
    expect(out.scope.notes.join(" ")).toMatch(/externalXRef could not be searched/);
    expect(out.scope.failures).toEqual([{ step: 'related search for term "ExampleVendor"', error: expect.stringContaining("returned 500") }]);
    expect(out.scope.complete).toBe(false);
    expect(fetchMock).toHaveBeenCalled();
  });

  it("explains that no related search ran when no terms were given", async () => {
    routedFetch(() => json([]));
    const out = JSON.parse((await call({ reference: "CASE-TEST-0002" })).content[0].text);
    expect(out.scope.relatedSearch).toEqual({ ran: false, reason: "no terms given" });
    expect(out.scope.notes.join(" ")).toMatch(/Pass the vendor\/product and its aliases/);
  });

  it.each([
    { reference: 'X" or id > 0 or summary contains "' },
    { reference: "a)" },
    { reference: "ok-ref", terms: ["bad[term]"] },
    { reference: "ok-ref", terms: ["a", "b", "c", "d", "e", "f", "g"].map((t) => `${t}${t}`) },
    { reference: "ok-ref", days: 91 },
    { reference: "ok-ref", maxRelated: 26 },
    { reference: "ok-ref", auditTickets: 6 },
  ])("rejects unsafe or unbounded input %#", async (args) => {
    const fetchMock = routedFetch(() => json([]));
    const result = await call(args);
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not treat a longer number that merely contains the reference as an exact match", async () => {
    routedFetch((url) => {
      if (url.pathname === `${API}/service/tickets/4321`) return json({ message: "missing" }, 404);
      if (url.pathname === `${API}/service/tickets`) {
        const c = url.searchParams.get("conditions") ?? "";
        if (c.includes('"4321"')) return json([{ id: 600001, summary: "Order 43210 shipped", owner: FAKE_OWNER }]);
        if (c.includes("ExampleVendor")) return json([relatedB]);
      }
      return json([]);
    });
    const out = JSON.parse((await call({ reference: "4321", terms: ["ExampleVendor"], auditTickets: 0 })).content[0].text);
    expect(out.exact.ownerStatus).toBe("no_exact_ticket_found");
    expect(out.exact.ownerEvidence).toEqual([]);
    expect(out.scope.notes.join(" ")).toMatch(/1 ticket\(s\) contained the reference only inside a longer number/);
    expect(out.scope.relatedSearch.ran).toBe(true);
    expect(out.relatedTickets.map((t: { id: number }) => t.id)).toEqual([800202]);
  });

  it("filters whole-token exact matches before applying the result cap and does not relabel an excluded exact ticket as related", async () => {
    const exactTickets = Array.from({ length: 11 }, (_, index) => ({
      id: 700000 + index,
      summary: `Case CASE-TEST-0001 item ${index}`,
      status: { name: "New" },
      owner: null,
      dateEntered: "2026-11-20T10:00:00Z",
    }));
    const excludedExact = {
      id: 700010,
      summary: "ExampleVendor related case CASE-TEST-0001",
      status: { name: "New" },
      owner: null,
      dateEntered: "2026-11-20T10:00:00Z",
    };
    const fetchMock = routedFetch((url) => {
      if (url.pathname === `${API}/service/tickets`) {
        const c = url.searchParams.get("conditions") ?? "";
        if (c.includes("CASE-TEST-0001")) return json(exactTickets);
        if (c.includes("ExampleVendor")) return json([excludedExact]);
      }
      return json([], 404);
    });

    const out = JSON.parse((await call({ reference: "CASE-TEST-0001", terms: ["ExampleVendor"], auditTickets: 0 })).content[0].text);

    expect(out.exact.tickets.map((t: { id: number }) => t.id)).toEqual(exactTickets.slice(0, 10).map((t) => t.id));
    expect(out.exact.truncated).toBe(true);
    expect(out.relatedTickets).toEqual([]);
    expect(out.scope.truncated).toBe(true);
    expect(out.scope.complete).toBe(false);
    expect(fetchMock).toHaveBeenCalled();
  });

  it("excludes exact tickets before capping related results", async () => {
    routedFetch((url) => {
      if (url.pathname === `${API}/service/tickets`) {
        const c = url.searchParams.get("conditions") ?? "";
        if (c.includes("CASE-TEST-0001")) return json([unownedExact[0]]);
        if (c.includes("ExampleVendor")) return json([unownedExact[0], relatedA]);
      }
      return json([]);
    });
    const out = JSON.parse((await call({ reference: "CASE-TEST-0001", terms: ["ExampleVendor"], maxRelated: 1, auditTickets: 0 })).content[0].text);
    expect(out.relatedTickets.map((t: { id: number }) => t.id)).toEqual([800201]);
  });

  it("marks the result incomplete when an audit lookup is unavailable", async () => {
    routedFetch((url) => {
      if (url.pathname === `${API}/service/tickets`) return json([unownedExact[0]]);
      if (url.pathname === `${API}/system/audittrail`) return json({ message: "no permission" }, 403);
      return json([]);
    });
    const out = JSON.parse((await call({ reference: "CASE-TEST-0001", relatedSearch: "never", auditTickets: 1 })).content[0].text);
    expect(out.scope.failures).toEqual([]);
    expect(out.exact.tickets[0].assignmentHistory.status).toBe("unavailable");
    expect(out.scope.complete).toBe(false);
  });

  it("includes audit truncation in the aggregate scope result", async () => {
    const auditEntries = Array.from({ length: 11 }, (_, index) => ({
      text: `Owner changed to ptester ${index}`,
      enteredBy: "admin1",
      enteredDate: `2026-11-18T09:${String(index).padStart(2, "0")}:00Z`,
      auditSubType: "Owner",
    }));
    routedFetch((url) => {
      if (url.pathname === `${API}/service/tickets`) return json([unownedExact[0]]);
      if (url.pathname === `${API}/system/audittrail`) return json(auditEntries);
      return json({}, 404);
    });
    const out = JSON.parse((await call({ reference: "CASE-TEST-0001", terms: [], auditTickets: 1 })).content[0].text);

    expect(out.exact.tickets[0].assignmentHistory.entries).toHaveLength(10);
    expect(out.exact.tickets[0].assignmentHistory.truncated).toBe(true);
    expect(out.scope.truncated).toBe(true);
    expect(out.scope.complete).toBe(false);
  });

  it("matches references as whole tokens", () => {
    expect(mentionsReference("Case CASE-TEST-0001 open", "case-test-0001")).toBe(true);
    expect(mentionsReference("Order 43210", "4321")).toBe(false);
    expect(mentionsReference("x4321", "4321")).toBe(false);
    expect(mentionsReference("RMA #4321.", "4321")).toBe(true);
    expect(mentionsReference(undefined, "4321")).toBe(false);
  });

  it("dedupes terms case-insensitively, keeping the first spelling", () => {
    expect(dedupeTerms(["ExampleVendor", " examplevendor ", "ExampleNet", "EXAMPLENET"])).toEqual(["ExampleVendor", "ExampleNet"]);
  });
});
