/**
 * Access tiers over HTTP: the caller's Entra roles select the ConnectWise API
 * member and the tool catalog for the request, on one endpoint.
 *
 * jose is mocked: a bearer token of the form "roles:<a>,<b>" verifies as a
 * token carrying those roles; anything else fails verification.
 */
import { request as httpRequest } from "node:http";
import type { Server as HttpServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("jose", async () => {
  const actual = await vi.importActual<typeof import("jose")>("jose");
  return {
    ...actual,
    createRemoteJWKSet: vi.fn(() => vi.fn()),
    jwtVerify: vi.fn(async (token: string) => {
      if (!token.startsWith("roles:")) throw new Error("signature verification failed");
      const roles = token.slice("roles:".length).split(",").filter(Boolean);
      return {
        payload: { tid: "tenant-1", roles, upn: "tech@example.com", oid: "oid-1", sub: "sub-1" },
        protectedHeader: { alg: "RS256" },
      };
    }),
  };
});

import { startHttpTransport } from "../index.js";

const STATIC_TOKEN = "a7c1e93f5b2d8064c9e1f3a5b7d9024681357ace9bdf02468ace13579bdf0246";

const ENV_KEYS = [
  "MCP_S2S_SECRET",
  "MCP_BEARER_TOKEN",
  "MCP_STATIC_TOKEN_TIER",
  "MCP_ALLOW_INSECURE_DEV",
  "MCP_HTTP_PORT",
  "MCP_HTTP_HOST",
  "MCP_TRUST_PROXY",
  "MCP_RATE_LIMIT_PER_MINUTE",
  "MCP_SSE_KEEPALIVE_SECONDS",
  "AUTH_MODE",
  "MCP_OAUTH_ENABLED",
  "MCP_SERVER_URL",
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_ID",
  "AZURE_AUDIENCE",
  "AZURE_REQUIRED_ROLE",
  "CW_WRITE_MODE",
  "CW_MANAGE_COMPANY_ID",
  "CW_MANAGE_PUBLIC_KEY",
  "CW_MANAGE_PRIVATE_KEY",
  "CW_MANAGE_CLIENT_ID",
  "CW_MANAGE_URL",
  "CW_TIERS",
  "CW_TIER_READONLY_ROLE",
  "CW_TIER_READONLY_PUBLIC_KEY",
  "CW_TIER_READONLY_PRIVATE_KEY",
  "CW_TIER_READONLY_WRITE_MODE",
  "CW_TIER_STAFF_ROLE",
  "CW_TIER_STAFF_PUBLIC_KEY",
  "CW_TIER_STAFF_PRIVATE_KEY",
  "CW_TIER_STAFF_WRITE_MODE",
] as const;

const savedEnv = new Map<string, string | undefined>();
for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);

const servers: HttpServer[] = [];

function useTierEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.MCP_SSE_KEEPALIVE_SECONDS = "0";
  process.env.MCP_HTTP_HOST = "127.0.0.1";
  process.env.MCP_HTTP_PORT = "0";
  process.env.AUTH_MODE = "env";
  process.env.MCP_OAUTH_ENABLED = "true";
  process.env.MCP_SERVER_URL = "https://cw.mcp.example.com";
  process.env.AZURE_TENANT_ID = "tenant-1";
  process.env.AZURE_CLIENT_ID = "app-1";
  process.env.AZURE_AUDIENCE = "api://app-1";
  process.env.CW_MANAGE_COMPANY_ID = "acme";
  process.env.CW_MANAGE_CLIENT_ID = "cw-client";
  process.env.CW_MANAGE_URL = "https://cw.example.invalid";
  // Not used in tier mode; present to prove the tier key wins.
  process.env.CW_MANAGE_PUBLIC_KEY = "single-public";
  process.env.CW_MANAGE_PRIVATE_KEY = "single-private";
  process.env.CW_WRITE_MODE = "write";
  process.env.CW_TIERS = "readonly,staff";
  process.env.CW_TIER_READONLY_ROLE = "CWM.ReadOnly";
  process.env.CW_TIER_READONLY_PUBLIC_KEY = "ro-public";
  process.env.CW_TIER_READONLY_PRIVATE_KEY = "ro-private-do-not-log";
  process.env.CW_TIER_STAFF_ROLE = "CWM.Staff";
  process.env.CW_TIER_STAFF_PUBLIC_KEY = "staff-public";
  process.env.CW_TIER_STAFF_PRIVATE_KEY = "staff-private-do-not-log";
  process.env.CW_TIER_STAFF_WRITE_MODE = "write";
}

function captureStderr(): { text: () => string; lines: () => string[] } {
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  });
  return { text: () => lines.join("\n"), lines: () => lines };
}

function installExitSpy() {
  return vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code ?? ""}`);
  }) as typeof process.exit);
}

interface HttpResult {
  status: number;
  body: string;
}

function post(port: number, token: string | null, body: string): Promise<HttpResult> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, method: "POST", path: "/mcp", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.setTimeout(5000, () => req.destroy(new Error("timeout POST /mcp")));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

const toolsList = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
const callListBoards = JSON.stringify({
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: { name: "cw_list_boards", arguments: {} },
});

function toolNames(body: string): string[] {
  const payload = JSON.parse(body) as { result?: { tools?: Array<{ name?: string }> } };
  return (payload.result?.tools ?? []).map((tool) => tool.name ?? "");
}

async function listen(): Promise<number> {
  const server = await startHttpTransport();
  servers.push(server);
  const info = server.address();
  if (!info || typeof info === "string") throw new Error("expected a TCP listen address");
  return info.port;
}

function stubConnectWise() {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: () => Promise.resolve("[]"),
    json: () => Promise.resolve([]),
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The API member key pair a mocked ConnectWise request was signed with. */
function basicCredentials(fetchMock: ReturnType<typeof vi.fn>): string {
  const init = fetchMock.mock.calls[0]?.[1] as { headers?: Record<string, string> } | undefined;
  const header = init?.headers?.Authorization ?? "";
  return Buffer.from(header.replace(/^Basic /, ""), "base64").toString("utf8");
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const server of servers.splice(0)) {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  }
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("tier startup", () => {
  it("logs tier names, roles and modes, and no key", async () => {
    useTierEnv();
    const logs = captureStderr();
    await listen();
    expect(logs.text()).toContain("readonly (role CWM.ReadOnly, read-only); staff (role CWM.Staff, write)");
    expect(logs.text()).toContain("Write mode: per access tier");
    expect(logs.text()).not.toContain("do-not-log");
    expect(logs.text()).not.toContain("ro-public");
  });

  it("refuses tiers without OAuth, with an incomplete tier, or with an unknown static-token tier", async () => {
    const exit = installExitSpy();

    useTierEnv();
    delete process.env.MCP_OAUTH_ENABLED;
    process.env.MCP_BEARER_TOKEN = STATIC_TOKEN;
    let logs = captureStderr();
    await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
    expect(logs.text()).toContain("needs MCP_OAUTH_ENABLED=true");

    useTierEnv();
    delete process.env.CW_TIER_STAFF_PRIVATE_KEY;
    logs = captureStderr();
    await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
    expect(logs.text()).toContain("Tier staff is missing CW_TIER_STAFF_PRIVATE_KEY");

    useTierEnv();
    process.env.MCP_STATIC_TOKEN_TIER = "admin";
    logs = captureStderr();
    await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
    expect(logs.text()).toContain("is not one of CW_TIERS");

    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe("tier selection on /mcp", () => {
  it("gives a read-only role the read tools and a write role the write tools", async () => {
    useTierEnv();
    captureStderr();
    const port = await listen();

    const readOnly = await post(port, "roles:CWM.ReadOnly", toolsList);
    expect(readOnly.status).toBe(200);
    expect(toolNames(readOnly.body)).toContain("cw_get_ticket");
    expect(toolNames(readOnly.body)).not.toContain("cw_create_ticket");

    const staff = await post(port, "roles:CWM.Staff", toolsList);
    expect(staff.status).toBe(200);
    expect(toolNames(staff.body)).toContain("cw_create_ticket");
  });

  it("signs ConnectWise requests with the tier's API member, not the single-member keys", async () => {
    useTierEnv();
    captureStderr();
    const port = await listen();

    let fetchMock = stubConnectWise();
    expect((await post(port, "roles:CWM.ReadOnly", callListBoards)).status).toBe(200);
    expect(basicCredentials(fetchMock)).toBe("acme+ro-public:ro-private-do-not-log");

    fetchMock = stubConnectWise();
    expect((await post(port, "roles:CWM.Staff", callListBoards)).status).toBe(200);
    expect(basicCredentials(fetchMock)).toBe("acme+staff-public:staff-private-do-not-log");
  });

  it("serves a caller holding several roles with the tier listed last", async () => {
    useTierEnv();
    captureStderr();
    const port = await listen();
    const fetchMock = stubConnectWise();
    await post(port, "roles:CWM.Staff,CWM.ReadOnly", callListBoards);
    expect(basicCredentials(fetchMock)).toContain("staff-public");
  });

  it("answers 403 to a signed-in caller with no tier role, and 401 to a bad token", async () => {
    useTierEnv();
    captureStderr();
    const port = await listen();
    const fetchMock = stubConnectWise();

    // AZURE_REQUIRED_ROLE's default is not a tier role, so it grants nothing here.
    const noRole = await post(port, "roles:CWM.Access", toolsList);
    expect(noRole.status).toBe(403);

    expect((await post(port, "not-a-token", toolsList)).status).toBe(401);
    expect((await post(port, null, toolsList)).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stamps the caller and the tier on the tool audit line", async () => {
    useTierEnv();
    const logs = captureStderr();
    const port = await listen();
    stubConnectWise();
    await post(port, "roles:CWM.Staff", callListBoards);

    const audit = logs
      .lines()
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.event === "tool_call");
    expect(audit).toMatchObject({ tool: "cw_list_boards", ok: true, user: "tech@example.com", tier: "staff" });
    expect(logs.text()).not.toContain("do-not-log");
  });
});

describe("static bearer token in tier mode", () => {
  it("is refused unless MCP_STATIC_TOKEN_TIER names a tier", async () => {
    useTierEnv();
    process.env.MCP_BEARER_TOKEN = STATIC_TOKEN;
    const logs = captureStderr();
    const port = await listen();
    expect((await post(port, STATIC_TOKEN, toolsList)).status).toBe(401);
    expect(logs.text()).toContain("Static bearer token is NOT accepted in tier mode");
  });

  it("gets exactly the named tier when MCP_STATIC_TOKEN_TIER is set", async () => {
    useTierEnv();
    process.env.MCP_BEARER_TOKEN = STATIC_TOKEN;
    process.env.MCP_STATIC_TOKEN_TIER = "readonly";
    captureStderr();
    const port = await listen();

    const list = await post(port, STATIC_TOKEN, toolsList);
    expect(list.status).toBe(200);
    expect(toolNames(list.body)).not.toContain("cw_create_ticket");

    const fetchMock = stubConnectWise();
    await post(port, STATIC_TOKEN, callListBoards);
    expect(basicCredentials(fetchMock)).toContain("ro-public");
  });
});
