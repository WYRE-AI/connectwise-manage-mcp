import { afterEach, describe, expect, it, vi } from "vitest";
import { signedWorkerFetch } from "./signed-worker.js";
import { buildConfigurationPatch } from "../tools/configuration-update.js";

const GATEWAY_HEADERS = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
  "X-CW-Company-Id": "acme",
  "X-CW-Public-Key": "pub",
  "X-CW-Private-Key": "priv",
  "X-CW-Client-Id": "client-guid",
};

function fakeResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });
}

async function callTool(name: string, args: Record<string, unknown>) {
  const response = await signedWorkerFetch(
    new Request("http://worker.local/mcp", {
      method: "POST",
      headers: GATEWAY_HEADERS,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    { AUTH_MODE: "gateway" },
  );
  expect(response.status).toBe(200);
  const { result } = (await response.json()) as {
    result: { isError?: boolean; content: { text: string }[] };
  };
  return result;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const createFields = { name: "Workstation", typeId: 1, companyId: 5 };
const warrantyExpirationDate = "2027-12-24T19:00:00-05:00";
const renewalFields = { warrantyExpirationDate, needsRenewalFlag: false };
const renewalPatch = [
  { op: "replace", path: "warrantyExpirationDate", value: warrantyExpirationDate },
  { op: "replace", path: "needsRenewalFlag", value: false },
];
const invalidDates = ["2027-12-24", "2027-12-24T19:00:00"];

describe("cw_create_configuration", () => {
  it("posts the company and type references and preserves the warranty offset and false flag", async () => {
    const created = { id: 42, ...renewalFields };
    const fetchMock = vi.fn().mockResolvedValueOnce(fakeResponse(created));
    vi.stubGlobal("fetch", fetchMock);

    const result = await callTool("cw_create_configuration", { ...createFields, ...renewalFields });

    expect(result.isError).not.toBe(true);
    expect(result.content[0].text).toBe(JSON.stringify(created, null, 2));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).pathname).toMatch(/\/company\/configurations$/);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      name: "Workstation",
      type: { id: 1 },
      company: { id: 5 },
      ...renewalFields,
    });
  });

  it.each([
    ...invalidDates.map((date) => ({ warrantyExpirationDate: date })),
    { needsRenewalFlag: "true" },
    { purchaseDate: invalidDates[0] },
    { installationDate: invalidDates[1] },
  ])("rejects invalid fields %j without calling Manage", async (args) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await callTool("cw_create_configuration", { ...createFields, ...args });
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("cw_update_configuration", () => {
  const operations = [
    { op: "add", path: "warrantyExpirationDate", value: "2027-12-25T00:00:00Z" },
    { op: "replace", path: "needsRenewalFlag", value: true },
    { op: "remove", path: "notes" },
  ];

  it.each([
    { args: renewalFields, expected: renewalPatch },
    { args: { operations }, expected: operations },
  ])("patches a configuration with $args", async ({ args, expected }) => {
    const updated = { id: 42 };
    const fetchMock = vi.fn().mockResolvedValueOnce(fakeResponse(updated));
    vi.stubGlobal("fetch", fetchMock);

    const result = await callTool("cw_update_configuration", { id: 42, ...args });

    expect(result.isError).not.toBe(true);
    expect(result.content[0].text).toBe(JSON.stringify(updated, null, 2));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).pathname).toMatch(/\/company\/configurations\/42$/);
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual(expected);
  });

  it.each([
    { args: { operations: [{ op: "add", path: "/warrantyExpirationDate", value: invalidDates[0] }] }, error: /warrantyExpirationDate/ },
    { args: { warrantyExpirationDate: invalidDates[1] }, error: /warrantyExpirationDate/ },
    { args: { operations: [{ op: "replace", path: "needsRenewalFlag", value: "false" }] }, error: /needsRenewalFlag/ },
    { args: { operations: [{ op: "replace", path: "notes" }] }, error: /value is required/ },
    { args: {}, error: /at least one operation/ },
    { args: { operations: [] }, error: /at least one operation/ },
    { args: { needsRenewalFlag: false, operations: [{ op: "remove", path: "/needsRenewalFlag" }] }, error: /either as a convenience field or in operations/ },
  ])("rejects invalid update $args without calling Manage", async ({ args, error }) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await callTool("cw_update_configuration", { id: 42, ...args });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(error);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("buildConfigurationPatch", () => {
  it("appends convenience operations in order without mutating the supplied operations", () => {
    const operation = { op: "replace", path: "notes", value: "Renewal pending" } as const;
    const operations = [operation];
    expect(buildConfigurationPatch({ operations, ...renewalFields })).toEqual([operation, ...renewalPatch]);
    expect(operations).toEqual([operation]);
  });

  it("validates the slash-prefixed warranty path and preserves the original raw operation", () => {
    const operation = { op: "replace", path: "/warrantyExpirationDate", value: warrantyExpirationDate } as const;
    expect(buildConfigurationPatch({ operations: [operation] })).toEqual([operation]);
    expect(() => buildConfigurationPatch({
      operations: [{ ...operation, value: "2027-12-24T19:00:00" }],
    })).toThrow(/timezone/);
    expect(() => buildConfigurationPatch({
      operations: [operation],
      warrantyExpirationDate,
    })).toThrow(/either as a convenience field or in operations/);
  });

  it("rejects duplicate normalized paths within operations", () => {
    const operations = [
      { op: "replace" as const, path: "needsRenewalFlag", value: true },
      { op: "replace" as const, path: "/needsRenewalFlag", value: false },
    ];

    expect(() => buildConfigurationPatch({ operations })).toThrow(/Duplicate configuration patch path/);
  });
});
