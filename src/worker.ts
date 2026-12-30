/**
 * Cloudflare Workers entry point for the ConnectWise Manage MCP Server.
 *
 * Serves the full MCP server over the Streamable HTTP transport using the SDK's
 * Web Standard transport (Request/Response), which runs natively on Workers.
 * It reuses the exact same `createMcpServer()` factory as the stdio / Node HTTP
 * entrypoints (see `mcp-server.ts`), so there is no second tool implementation
 * to maintain.
 *
 * Every /mcp request except OPTIONS preflight requires X-Gateway-S2S signed
 * with CONDUIT_S2S_SECRET, regardless of AUTH_MODE. For local development only,
 * MCP_ALLOW_INSECURE_DEV=1 permits an empty secret. Placeholders always fail.
 *
 * ConnectWise credentials are resolved per request according to AUTH_MODE:
 * 1. Gateway headers (when AUTH_MODE=gateway):
 *    - X-CW-Company-Id
 *    - X-CW-Public-Key
 *    - X-CW-Private-Key
 *    - X-CW-Client-Id
 *    - X-CW-Url (optional)
 * 2. Worker secrets / vars (env mode):
 *    - CW_MANAGE_COMPANY_ID
 *    - CW_MANAGE_PUBLIC_KEY
 *    - CW_MANAGE_PRIVATE_KEY
 *    - CW_MANAGE_CLIENT_ID
 *    - CW_MANAGE_URL (optional)
 *
 * Gateway mode requires ConnectWise headers on every signed MCP request.
 * In env mode (default), `tools/list` and `initialize` work without ConnectWise
 * credentials. With credentials set, /mcp also requires Authorization: Bearer
 * <MCP_BEARER_TOKEN> and returns 503 if the token is not configured.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  createMcpServer,
  resolveGatewayConfig,
  buildConfig,
  type CwManageConfig,
} from "./mcp-server.js";
import { KNOWN_PLACEHOLDER_SECRETS, S2S_HEADER, verifyS2sHeader } from "./s2s-verify.js";

export interface Env {
  CW_MANAGE_COMPANY_ID?: string;
  CW_MANAGE_PUBLIC_KEY?: string;
  CW_MANAGE_PRIVATE_KEY?: string;
  CW_MANAGE_CLIENT_ID?: string;
  CW_MANAGE_URL?: string;
  AUTH_MODE?: string;
  CONDUIT_S2S_SECRET?: string;
  MCP_ALLOW_INSECURE_DEV?: string;
  CORS_ALLOWED_ORIGINS?: string;
  LOG_LEVEL?: string;
  /** Required in env mode when CW_MANAGE_* secrets are set. */
  MCP_BEARER_TOKEN?: string;
}

/** Constant-time string compare (no early exit on the first differing byte). */
function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}

function hasEnvCredentials(env: Env): boolean {
  return Boolean(
    env.CW_MANAGE_COMPANY_ID ||
      env.CW_MANAGE_PUBLIC_KEY ||
      env.CW_MANAGE_PRIVATE_KEY ||
      env.CW_MANAGE_CLIENT_ID,
  );
}

const MIN_S2S_SECRET_LENGTH = 32;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, X-Gateway-S2S, Mcp-Session-Id, MCP-Protocol-Version, X-CW-Company-Id, X-CW-Public-Key, X-CW-Private-Key, X-CW-Client-Id, X-CW-Url",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function withCors(res: Response, request: Request, env: Env): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  headers.delete("Access-Control-Allow-Origin");
  const origin = request.headers.get("Origin");
  if (
    origin &&
    origin !== "*" &&
    env.CORS_ALLOWED_ORIGINS?.split(",").some((entry) => entry.trim() === origin)
  ) {
    headers.set("Access-Control-Allow-Origin", origin);
  }
  if (
    env.CORS_ALLOWED_ORIGINS &&
    !headers.get("Vary")?.split(",").some((field) => field.trim().toLowerCase() === "origin")
  ) {
    headers.append("Vary", "Origin");
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return withCors(await handleRequest(request, env), request, env);
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  // CORS preflight
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  // Keep liveness probes open.
  if (url.pathname === "/health" || url.pathname === "/healthz") {
    return json({ status: "ok" });
  }

  if (url.pathname === "/mcp") {
    const secret = env.CONDUIT_S2S_SECRET?.trim() ?? "";
    if (
      (secret.length > 0 && secret.length < MIN_S2S_SECRET_LENGTH) ||
      KNOWN_PLACEHOLDER_SECRETS.has(secret.toLowerCase()) ||
      (!secret && env.MCP_ALLOW_INSECURE_DEV !== "1")
    ) {
      return json(
        { error: `CONDUIT_S2S_SECRET must be a non-placeholder secret of at least ${MIN_S2S_SECRET_LENGTH} characters.` },
        503,
      );
    }
    if (secret && !verifyS2sHeader(request.headers.get(S2S_HEADER) ?? undefined, secret)) {
      return json(
        {
          error:
            "Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.",
        },
        401,
      );
    }

    const authMode = env.AUTH_MODE || "env";
    if (authMode !== "env" && authMode !== "gateway") {
      return json({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' }, 400);
    }

    let configOverride: CwManageConfig | undefined;
    if (authMode === "gateway") {
      const { config, error } = resolveGatewayConfig(
        (name) => request.headers.get(name) ?? undefined,
      );
      if (error) {
        return json(
          {
            error: "Missing credentials",
            message: error,
            required: [
              "X-CW-Company-Id",
              "X-CW-Public-Key",
              "X-CW-Private-Key",
              "X-CW-Client-Id",
            ],
            optional: ["X-CW-Url"],
          },
          401,
        );
      }
      configOverride = config;
    } else {
      if (hasEnvCredentials(env)) {
        const expected = env.MCP_BEARER_TOKEN?.trim();
        if (!expected) {
          return json(
            {
              error: "Not configured",
              message:
                "This Worker has ConnectWise credentials but no MCP_BEARER_TOKEN, so /mcp is disabled. Set the MCP_BEARER_TOKEN secret.",
            },
            503,
          );
        }
        const header = request.headers.get("Authorization") ?? "";
        const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
        if (!presented || !timingSafeEqual(presented, expected)) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "WWW-Authenticate": 'Bearer realm="connectwise-manage-mcp"',
            },
          });
        }
      }
      // env mode: build config from Worker secrets if present.
      // (Absent creds are fine — tools/list still works, tools/call errors.)
      const { config } = buildConfig(
        env.CW_MANAGE_COMPANY_ID,
        env.CW_MANAGE_PUBLIC_KEY,
        env.CW_MANAGE_PRIVATE_KEY,
        env.CW_MANAGE_CLIENT_ID,
        env.CW_MANAGE_URL,
      );
      configOverride = config;
    }

    // Fresh server + transport per request (stateless).
    const server = createMcpServer(configOverride);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);

    try {
      return await transport.handleRequest(request);
    } finally {
      await transport.close();
      await server.close();
    }
  }

  return json({ error: "Not found", endpoints: ["/mcp", "/health"] }, 404);
}
