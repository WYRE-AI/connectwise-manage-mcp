/**
 * Shared MCP server factory for ConnectWise Manage.
 *
 * This module is **side-effect free** (importing it never starts a transport),
 * so it can be reused by every entrypoint:
 * - `index.ts`  — stdio + Node HTTP transport
 * - `worker.ts` — Cloudflare Workers (Web Standard) transport
 *
 * Credentials are resolved per request, in order:
 * 1. An explicit `CwManageConfig` override (gateway mode / Workers headers).
 * 2. `getConfig()` reading from `process.env` (env mode).
 *
 * `tools/list` and `initialize` work without credentials; when no config is
 * available, only a single diagnostic `cw_test_connection` tool is registered,
 * so credential-requiring calls fail with a clear, graceful message.
 */

import { getConfig, CwManageClient, type CwManageConfig } from "./api-client.js";
import { registerCardResources } from "./resources.js";
import {
  PolicyMcpServer,
  resolveWriteMode,
  type ToolAuditContext,
  type ToolAuditHook,
  type WriteMode,
} from "./tool-policy.js";
import { registerTicketTools } from "./tools/tickets.js";
import { registerCompanyTools } from "./tools/companies.js";
import { registerContactTools } from "./tools/contacts.js";
import { registerProjectTools } from "./tools/projects.js";
import { registerTimeEntryTools } from "./tools/time-entries.js";
import { registerScheduleTools } from "./tools/schedule.js";
import { registerMemberTools } from "./tools/members.js";
import { registerConfigurationTools } from "./tools/configurations.js";
import { registerServiceTools } from "./tools/service.js";
import { registerActivityTools } from "./tools/activities.js";
import { registerCatalogTools } from "./tools/catalog.js";
import { registerProcurementTools } from "./tools/procurement.js";
import { registerHealthTools } from "./tools/health.js";
import { registerAgreementTools } from "./tools/agreements.js";
import { registerOpportunityTools } from "./tools/opportunities.js";
import { registerFinanceProcurementTools } from "./tools/finance-procurement.js";
import { registerProjectProcurementTools } from "./tools/project-procurement.js";
import { READ_ONLY } from "./tools/annotations.js";

export type { CwManageConfig, WriteMode };

export interface CreateMcpServerOptions {
  /**
   * Which tools to register. Defaults to CW_WRITE_MODE from the environment,
   * and to read-only when that is unset. Transports resolve it once at
   * startup and pass it in, so a bad value fails there rather than on every
   * request.
   */
  writeMode?: WriteMode;
  /** Per-call audit sink. Omit for the stderr default; `null` turns it off. */
  audit?: ToolAuditHook | null;
  /** Caller and access tier stamped on every audit entry of this server. */
  auditContext?: ToolAuditContext;
}

function writeModeFromEnv(): WriteMode {
  const value = typeof process !== "undefined" && process.env ? process.env.CW_WRITE_MODE : undefined;
  return resolveWriteMode(value);
}

/**
 * Build a validated CwManageConfig from raw values.
 * Returns `{ config }` on success or `{ error }` when required fields are
 * missing. Shared by every transport (Node HTTP headers, Workers headers).
 */
export function buildConfig(
  companyId: string | undefined,
  publicKey: string | undefined,
  privateKey: string | undefined,
  clientId: string | undefined,
  baseUrl?: string,
): { config?: CwManageConfig; error?: string } {
  if (!companyId || !publicKey || !privateKey || !clientId) {
    return {
      error:
        "Missing credentials: X-CW-Company-Id, X-CW-Public-Key, X-CW-Private-Key, X-CW-Client-Id (or CW_MANAGE_* environment variables)",
    };
  }

  const resolvedBaseUrl = (
    baseUrl || "https://api-na.myconnectwise.net"
  ).replace(/\/+$/, "");

  return {
    config: {
      baseUrl: resolvedBaseUrl,
      companyId,
      publicKey,
      privateKey,
      clientId,
    },
  };
}

/**
 * Resolve per-request gateway credentials from a header accessor.
 *
 * Works with any transport: pass a getter that returns a (lowercased) header
 * value. Returns `{ config }` on success, or `{ error }` when required headers
 * are missing.
 */
export function resolveGatewayConfig(
  getHeader: (lowerName: string) => string | undefined,
): { config?: CwManageConfig; error?: string } {
  const result = buildConfig(
    getHeader("x-cw-company-id"),
    getHeader("x-cw-public-key"),
    getHeader("x-cw-private-key"),
    getHeader("x-cw-client-id"),
    getHeader("x-cw-url"),
  );
  // The caller picks this URL, so the client checks it before every request.
  if (result.config && getHeader("x-cw-url")) {
    result.config.untrustedBaseUrl = true;
  }
  return result;
}

/**
 * Create a fresh MCP server instance with all handlers registered.
 * Called once for stdio, or per-request for HTTP / Workers transports.
 *
 * @param configOverride - Optional config (gateway mode / Workers headers).
 *   When provided, the client is built from it instead of reading process.env.
 * @param options - Write mode and audit sink; see CreateMcpServerOptions.
 */
export function createMcpServer(
  configOverride?: CwManageConfig,
  options: CreateMcpServerOptions = {},
): PolicyMcpServer {
  const server = new PolicyMcpServer(
    {
      name: "connectwise-manage-mcp",
      version: "2.5.0",
    },
    {
      capabilities: {
        extensions: {
          "io.modelcontextprotocol/ui": {},
        },
      },
    },
    {
      writeMode: options.writeMode ?? writeModeFromEnv(),
      audit: options.audit,
      auditContext: options.auditContext,
    },
  );

  // MCP Apps (SEP-1865): the ui:// ticket card is static embedded HTML, so it
  // is served with or without credentials (hosts may prefetch it).
  registerCardResources(server);

  const config = configOverride ?? getConfig();

  if (!config) {
    // Register a single diagnostic tool so the client gets a clear error
    server.tool(
      "cw_test_connection",
      "Test the connection to ConnectWise Manage.",
      {},
      READ_ONLY,
      async () => ({
        content: [
          {
            type: "text",
            text: [
              "Error: Missing ConnectWise Manage credentials.",
              "",
              "Required environment variables:",
              "  CW_MANAGE_COMPANY_ID        - Your ConnectWise company identifier",
              "  CW_MANAGE_PUBLIC_KEY        - API member public key",
              "  CW_MANAGE_PRIVATE_KEY       - API member private key",
              "  CW_MANAGE_CLIENT_ID         - Client ID from ConnectWise Developer Portal",
              "",
              "Optional:",
              "  CW_MANAGE_URL               - API base URL",
              "    Cloud:       https://api-na.myconnectwise.net (default)",
              "                 https://api-eu.myconnectwise.net",
              "                 https://api-au.myconnectwise.net",
              "    Self-hosted: https://cwm.yourcompany.com",
              "  CW_MANAGE_REJECT_UNAUTHORIZED - Set to 'false' for self-signed certs",
            ].join("\n"),
          },
        ],
        isError: true,
      }),
    );
    return server;
  }

  const client = new CwManageClient(config);

  registerTicketTools(server, client);
  registerCompanyTools(server, client);
  registerContactTools(server, client);
  registerProjectTools(server, client);
  registerTimeEntryTools(server, client);
  registerScheduleTools(server, client);
  registerMemberTools(server, client);
  registerConfigurationTools(server, client);
  registerServiceTools(server, client);
  registerActivityTools(server, client);
  registerCatalogTools(server, client);
  registerProcurementTools(server, client);
  registerHealthTools(server, client, server.writeMode);
  registerAgreementTools(server, client);
  registerOpportunityTools(server, client);
  registerFinanceProcurementTools(server, client);
  registerProjectProcurementTools(server, client);

  return server;
}
