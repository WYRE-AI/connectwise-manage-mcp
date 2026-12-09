import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CwManageClient, hasApiStatus } from "../api-client.js";
import { customFieldConditionsSchema } from "./custom-field-conditions.js";
import { buildTicketNoteBody, mapCreatedNoteResponse } from "./note-payload.js";
import { READ_ONLY, ADDITIVE_WRITE } from "./annotations.js";

// Conditions that already say which projects the caller wants by state. When
// one of these appears the implicit "closedFlag = false" would contradict it
// (status/name = "Closed" AND closedFlag = false is always empty), so it is
// skipped unless the caller set activeOnly explicitly. Quoted literals are
// stripped first so name like "%status%" does not count.
const STATE_CONDITION = /\b(closedFlag|closedDate|status)\b/i;

// Removes '...' and "..." literals (backslash escapes the next character) in a
// single left-to-right pass, so the work is linear in the input length. An
// unterminated literal runs to the end of the string and is dropped, so nothing
// after a stray opening quote can count as a state condition.
export function stripQuotedLiterals(conditions: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < conditions.length; i++) {
    const ch = conditions[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else {
      out += ch;
    }
  }
  return out;
}

export function conditionsSelectProjectState(conditions: string | undefined): boolean {
  if (!conditions) return false;
  return STATE_CONDITION.test(stripQuotedLiterals(conditions));
}

export function registerProjectTools(server: McpServer, client: CwManageClient) {
  server.tool(
    "cw_search_projects",
    "Search projects in ConnectWise Manage. Returns active (open) projects only by default (closedFlag = false), which keeps large instances fast; set activeOnly to false to include closed projects. The default is skipped when 'conditions' already filters on closedFlag, closedDate or status (e.g. status/name = \"Closed\" or closedFlag = true), so closed-project queries work without activeOnly; pass activeOnly explicitly to force either behavior. Use 'fields' to return only the columns you need (e.g. \"id,name,status/name,company/name\"). Filter on custom fields with 'customFieldConditions' (e.g. caption=\"Contract Type\" AND value=\"Managed\").",
    {
      conditions: z.string().optional().describe("ConnectWise conditions query string, ANDed with the active filter"),
      customFieldConditions: customFieldConditionsSchema,
      activeOnly: z
        .boolean()
        .optional()
        .describe(
          "Only open projects, closedFlag = false. Default: true, unless 'conditions' filters on closedFlag, closedDate or status, in which case the default is off. Set false to include closed projects; set true to force open-only",
        ),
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
      const openOnly = activeOnly ?? !conditionsSelectProjectState(conditions);
      if (openOnly) parts.push("closedFlag = false");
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
}
