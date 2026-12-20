import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CwManageClient } from "../api-client.js";
import { customFieldConditionsSchema } from "./custom-field-conditions.js";
import { buildConfigurationPatch, configurationDateTime, configurationPatchOperation } from "./configuration-update.js";
import { READ_ONLY, ADDITIVE_WRITE, DESTRUCTIVE_WRITE } from "./annotations.js";

export function registerConfigurationTools(server: McpServer, client: CwManageClient) {
  server.tool(
    "cw_search_configurations",
    "Search configuration items (assets/CIs) in ConnectWise Manage. Filter on custom fields with 'customFieldConditions' (e.g. caption=\"Contract Type\" AND value=\"Managed\").",
    {
      conditions: z.string().optional().describe("ConnectWise conditions query string (e.g. \"company/name = 'Acme'\")"),
      customFieldConditions: customFieldConditionsSchema,
      page: z.number().optional().describe("Page number (default: 1)"),
      pageSize: z.number().optional().describe("Results per page (default: 25, max: 1000)"),
      orderBy: z.string().optional().describe("Field to order by"),
    },
    READ_ONLY,
    async ({ conditions, customFieldConditions, page, pageSize, orderBy }) => {
      const result = await client.get("/company/configurations", {
        conditions,
        customFieldConditions,
        page: page ?? 1,
        pageSize: pageSize ?? 25,
        orderBy,
      });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_get_configuration",
    "Get a specific configuration item (asset/CI) by ID.",
    {
      id: z.number().describe("Configuration item ID"),
    },
    READ_ONLY,
    async ({ id }) => {
      const result = await client.get(`/company/configurations/${id}`);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_create_configuration",
    "Create a configuration item (asset/CI) in ConnectWise Manage. Set warrantyExpirationDate and needsRenewalFlag for renewal and expiration reminders. Dates must be ISO 8601 date-times with a timezone (Z or ±hh:mm).",
    {
      name: z.string().describe("Configuration item name"),
      typeId: z.number().describe("Configuration type ID"),
      companyId: z.number().describe("Company ID"),
      statusId: z.number().optional().describe("Configuration status ID"),
      contactId: z.number().optional().describe("Contact ID"),
      siteId: z.number().optional().describe("Company site ID"),
      serialNumber: z.string().optional(),
      modelNumber: z.string().optional(),
      tagNumber: z.string().optional(),
      notes: z.string().optional(),
      vendorNotes: z.string().optional(),
      purchaseDate: configurationDateTime.optional(),
      installationDate: configurationDateTime.optional(),
      warrantyExpirationDate: configurationDateTime.optional(),
      needsRenewalFlag: z.boolean().optional(),
      activeFlag: z.boolean().optional(),
    },
    ADDITIVE_WRITE,
    async ({ typeId, companyId, statusId, contactId, siteId, ...fields }) => {
      const body: Record<string, unknown> = {
        ...fields,
        type: { id: typeId },
        company: { id: companyId },
      };
      if (statusId !== undefined) body.status = { id: statusId };
      if (contactId !== undefined) body.contact = { id: contactId };
      if (siteId !== undefined) body.site = { id: siteId };

      const result = await client.post("/company/configurations", body);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_update_configuration",
    "Update a configuration item using JSON Patch or set warrantyExpirationDate and needsRenewalFlag directly for renewal and expiration reminders. warrantyExpirationDate must be an ISO 8601 date-time with a timezone (Z or ±hh:mm). Each convenience field appends a replace operation and must target a different path from every provided operation.",
    {
      id: z.number().describe("Configuration item ID"),
      operations: z.array(configurationPatchOperation).optional().describe("JSON Patch operations (add, replace, or remove). Add and replace require a value."),
      warrantyExpirationDate: configurationDateTime.optional(),
      needsRenewalFlag: z.boolean().optional(),
    },
    DESTRUCTIVE_WRITE,
    async ({ id, ...update }) => {
      const patch = buildConfigurationPatch(update);
      const result = await client.patch(`/company/configurations/${id}`, patch);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );
}
