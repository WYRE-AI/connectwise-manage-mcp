import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleAuthorize, handleToken } from "../auth/routes.js";
import type { EntraConfig } from "../auth/types.js";

const config = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  clientId: "22222222-2222-4222-8222-222222222222",
} as EntraConfig;

const expectedScope =
  `api://${config.clientId}/access_as_user openid profile email offline_access`;

function response() {
  const captured = { status: 0, body: "", headers: {} as Record<string, string> };
  const res = {
    writeHead(status: number, headers?: Record<string, string>) {
      captured.status = status;
      captured.headers = headers ?? {};
      return res;
    },
    end(body?: string) {
      captured.body = body ?? "";
    },
  } as unknown as ServerResponse;
  return { res, captured };
}

async function token(entries: [string, string][], status = 200) {
  const req = new EventEmitter();
  queueMicrotask(() => {
    req.emit("data", Buffer.from(new URLSearchParams(entries).toString()));
    req.emit("end");
  });
  const upstream =
    status === 200
      ? { access_token: "new-access", refresh_token: "rotated-refresh", expires_in: 3600 }
      : { error: "invalid_grant", error_description: "Refresh token expired" };
  const fetchMock = vi.fn(async () =>
    new Response(JSON.stringify(upstream), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const { res, captured } = response();
  await handleToken(req as unknown as IncomingMessage, res, config);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  return { url, sent: new URLSearchParams(String(init.body)), captured, upstream };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Entra token refresh", () => {
  it("sends the original scopes when a refresh request omits scope", async () => {
    const result = await token([
      ["grant_type", "refresh_token"],
      ["refresh_token", "original-refresh"],
      ["client_id", "client-supplied-id"],
      ["resource", "https://mcp.example.invalid/mcp"],
    ]);

    expect(result.url).toBe(
      `https://login.microsoftonline.com/${config.tenantId}/oauth2/v2.0/token`,
    );
    expect(Object.fromEntries(result.sent)).toEqual({
      grant_type: "refresh_token",
      refresh_token: "original-refresh",
      client_id: config.clientId,
      scope: expectedScope,
    });
    expect(result.captured.status).toBe(200);
    expect(JSON.parse(result.captured.body)).toEqual(result.upstream);
  });

  it("uses the same scopes for refresh as for the initial authorization", async () => {
    const { res, captured } = response();
    handleAuthorize(
      { url: "/authorize?response_type=code&code_challenge=abc&code_challenge_method=S256" } as IncomingMessage,
      res,
      config,
    );
    const authorizeScope = new URL(captured.headers.Location!).searchParams.get("scope");
    const refreshed = await token([
      ["grant_type", "refresh_token"],
      ["refresh_token", "original-refresh"],
    ]);
    expect(refreshed.sent.get("scope")).toBe(authorizeScope);
  });

  it.each([
    ["empty", [] as [string, string][]],
    ["present", [["scope", ""]] as [string, string][]],
  ])("returns the upstream error without retrying when Entra rejects a refresh (%s scope)", async (_name, extra) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await token(
      [["grant_type", "refresh_token"], ["refresh_token", "expired-refresh"], ...extra],
      400,
    );
    expect(result.sent.get("scope")).toBe(expectedScope);
    expect(result.captured.status).toBe(400);
    expect(JSON.parse(result.captured.body)).toEqual(result.upstream);
  });

  it.each([
    [[""] as string[]],
    [["openid profile"]],
    [["https://graph.microsoft.com/.default"]],
    [["openid", "offline_access"]],
  ])("replaces client-supplied refresh scopes %j with the fixed scopes", async (scopes) => {
    const result = await token([
      ["grant_type", "refresh_token"],
      ["refresh_token", "original-refresh"],
      ...scopes.map((s): [string, string] => ["scope", s]),
    ]);
    expect(result.sent.getAll("scope")).toEqual([expectedScope]);
  });

  it("leaves authorization code exchanges without scope unchanged", async () => {
    const result = await token([
      ["grant_type", "authorization_code"],
      ["code", "auth-code"],
      ["redirect_uri", "https://claude.ai/api/mcp/auth_callback"],
      ["code_verifier", "verifier"],
    ]);
    expect(Object.fromEntries(result.sent)).toEqual({
      grant_type: "authorization_code",
      code: "auth-code",
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      code_verifier: "verifier",
      client_id: config.clientId,
    });
  });

  it("still replaces scope on authorization code exchanges when present", async () => {
    const result = await token([
      ["grant_type", "authorization_code"],
      ["code", "auth-code"],
      ["scope", "openid"],
    ]);
    expect(result.sent.get("scope")).toBe(expectedScope);
  });

  it("does not add scope to other grants", async () => {
    const result = await token([["grant_type", "client_credentials"]]);
    expect(result.sent.has("scope")).toBe(false);
  });
});
