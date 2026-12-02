import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CwManageClient, hasApiStatus } from "../api-client.js";
import { customFieldConditionsSchema } from "./custom-field-conditions.js";
import { buildTicketNoteBody, mapCreatedNoteResponse } from "./note-payload.js";
import { READ_ONLY, ADDITIVE_WRITE, DESTRUCTIVE_WRITE } from "./annotations.js";

export function registerProjectTools(server: McpServer, client: CwManageClient) {
  server.tool(
    "cw_search_projects",
    "Search projects in ConnectWise Manage. Returns active (open) projects only by default (closedFlag = false), which keeps large instances fast; set activeOnly to false to include closed projects. Use 'fields' to return only the columns you need (e.g. \"id,name,status/name,company/name\"). Filter on custom fields with 'customFieldConditions' (e.g. caption=\"Contract Type\" AND value=\"Managed\").",
    {
      conditions: z.string().optional().describe("ConnectWise conditions query string, ANDed with the active filter"),
      customFieldConditions: customFieldConditionsSchema,
      activeOnly: z
        .boolean()
        .optional()
        .describe("Only open projects, closedFlag = false (default: true). Set false to include closed projects"),
      fields: z
        .string()
        .max(1000)
        .optional()
        .describe("Comma-separated field list to return (e.g. \"id,name,status/name,company/name\")"),
      page: z.number().optional().describe("Page number (default: 1)"),
      pageSize: z.number().optional().describe("Results per page (default: 25, max: 1000)"),
      orderBy: z.string().optional().describe("Field to order by"),
    },
    READ_ONLY,
    async ({ conditions, activeOnly, fields, customFieldConditions, page, pageSize, orderBy }) => {
      const parts: string[] = [];
      if (activeOnly ?? true) parts.push("closedFlag = false");
      if (conditions && conditions.trim()) parts.push(`(${conditions})`);
      const result = await client.get("/project/projects", {
        conditions: parts.join(" and ") || undefined,
        fields,
        customFieldConditions,
        page: page ?? 1,
        pageSize: pageSize ?? 25,
        orderBy,
      });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_get_project",
    "Get a specific project by ID.",
    {
      id: z.number().describe("Project ID"),
    },
    READ_ONLY,
    async ({ id }) => {
      const result = await client.get(`/project/projects/${id}`);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_search_project_tickets",
    "Search tickets under a project. Use projectId to filter by project, or conditions for CW query syntax. Filter on custom fields with 'customFieldConditions' (e.g. caption=\"Contract Type\" AND value=\"Managed\").",
    {
      projectId: z.number().optional().describe("Filter by project ID"),
      conditions: z.string().optional().describe("ConnectWise conditions query string"),
      customFieldConditions: customFieldConditionsSchema,
      page: z.number().optional().describe("Page number (default: 1)"),
      pageSize: z.number().optional().describe("Results per page (default: 25, max: 1000)"),
      orderBy: z.string().optional().describe("Field to order by (e.g. 'id desc')"),
    },
    READ_ONLY,
    async ({ projectId, conditions, customFieldConditions, page, pageSize, orderBy }) => {
      const conditionParts: string[] = [];
      if (projectId !== undefined) conditionParts.push(`project/id=${projectId}`);
      if (conditions) conditionParts.push(conditions);

      const result = await client.get("/project/tickets", {
        conditions: conditionParts.join(" and ") || undefined,
        customFieldConditions,
        page: page ?? 1,
        pageSize: pageSize ?? 25,
        orderBy,
      });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_get_project_ticket",
    "Get a specific project ticket by ID.",
    {
      id: z.number().describe("Project ticket ID"),
    },
    READ_ONLY,
    async ({ id }) => {
      const result = await client.get(`/project/tickets/${id}`);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_get_project_ticket_notes",
    "Get all notes on a project ticket, including notes from any child tickets.",
    {
      id: z.number().describe("Project ticket ID"),
      page: z.number().optional().describe("Page number (default: 1)"),
      pageSize: z.number().optional().describe("Results per page (default: 25, max: 1000)"),
    },
    READ_ONLY,
    async ({ id, page, pageSize }) => {
      try {
        const result = await client.get(`/project/tickets/${id}/allNotes`, {
          page: page ?? 1,
          pageSize: pageSize ?? 25,
        });
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: unknown) {
        if (hasApiStatus(err, 404, 405)) {
          // allNotes not supported on this CWM version — fall back to /notes
          const result = await client.get(`/project/tickets/${id}/notes`, {
            page: page ?? 1,
            pageSize: pageSize ?? 25,
          });
          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        }
        throw err;
      }
    },
  );

  server.tool(
    "cw_add_project_ticket_note",
    "Add a note to a project ticket. Use internalAnalysisFlag for internal-only notes or resolutionFlag for resolution notes. Defaults to a plain discussion note. emailContactFlag, emailResourceFlag, and emailCcFlag are not note fields, are not sent, and never default to true. memberId is sent as member.id only when set.",
    {
      id: z.number().describe("Project ticket ID"),
      text: z.string().describe("Note text content"),
      detailDescriptionFlag: z.boolean().optional().describe("Add as detail description (default: unset)"),
      internalAnalysisFlag: z.boolean().optional().describe("Mark as internal analysis only (default: unset)"),
      resolutionFlag: z.boolean().optional().describe("Mark as resolution note (default: unset)"),
      memberId: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Author member id, sent as member { id } only when set. Omit and Manage attributes the note to the API member."),
    },
    ADDITIVE_WRITE,
    async ({ id, text, detailDescriptionFlag, internalAnalysisFlag, resolutionFlag, memberId }) => {
      const body = buildTicketNoteBody({
        text,
        detailDescriptionFlag,
        internalAnalysisFlag,
        resolutionFlag,
        memberId,
      });

      try {
        const result = await client.post<Record<string, unknown>>(`/project/tickets/${id}/notes`, body);
        const mapped = mapCreatedNoteResponse(result, {
          detailDescriptionFlag,
          internalAnalysisFlag,
          resolutionFlag,
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(mapped, null, 2) }] };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { content: [{ type: "text" as const, text: msg }], isError: true as const };
      }
    },
  );

  server.tool(
    "cw_create_project",
    "Create a new project.",
    {
      name: z.string().describe("Project name"),
      boardId: z.number().describe("Project board ID"),
      companyId: z.number().describe("Company ID"),
      estimatedStart: z.string().optional().describe("Estimated start date (ISO 8601)"),
      estimatedEnd: z.string().optional().describe("Estimated end date (ISO 8601)"),
      description: z.string().optional().describe("Project description"),
      managerId: z.number().optional().describe("Project manager member ID"),
    },
    ADDITIVE_WRITE,
    async ({ name, boardId, companyId, estimatedStart, estimatedEnd, description, managerId }) => {
      const body: Record<string, unknown> = {
        name,
        board: { id: boardId },
        company: { id: companyId },
      };
      if (estimatedStart) body.estimatedStart = estimatedStart;
      if (estimatedEnd) body.estimatedEnd = estimatedEnd;
      if (description) body.description = description;
      if (managerId) body.manager = { id: managerId };

      const result = await client.post("/project/projects", body);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_update_project_ticket",
    "Update an existing project ticket using JSON Patch operations (Manage PATCH /project/tickets/{id}). Use this for status, owner or summary changes on project tickets; cw_update_ticket is service-board only.",
    {
      id: z.number().describe("Project ticket ID"),
      operations: z
        .array(
          z.object({
            op: z.enum(["replace", "add", "remove"]).describe("Patch operation"),
            path: z.string().describe("JSON path (e.g. 'status/id', 'summary')"),
            value: z.unknown().optional().describe("New value"),
          }),
        )
        .describe("Array of JSON Patch operations"),
    },
    DESTRUCTIVE_WRITE,
    async ({ id, operations }) => {
      const result = await client.patch(`/project/tickets/${id}`, operations);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );
}
