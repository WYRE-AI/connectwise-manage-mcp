import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CwManageClient } from "../api-client.js";
import { READ_ONLY, ADDITIVE_WRITE, DESTRUCTIVE_WRITE } from "./annotations.js";

/**
 * Ticket tasks: the checklist on a service or project ticket
 * (Manage `Task` model, `/service/tickets/{id}/tasks` and
 * `/project/tickets/{id}/tasks`).
 */

const ticketTypeSchema = z
  .enum(["service", "project"])
  .optional()
  .describe("Which kind of ticket the id belongs to: 'service' (default) or 'project'");

export function ticketTasksPath(ticketType: "service" | "project" | undefined, ticketId: number): string {
  return `/${ticketType ?? "service"}/tickets/${ticketId}/tasks`;
}

/** Manage accepts 1 to 2147483647 for a task's priority. */
const MAX_PRIORITY = 2147483647;

/**
 * Priority that places a new task after the ticket's existing ones.
 *
 * Manage stores 0 when a create omits priority, but then rejects every later
 * PATCH of that task ("The field priority must be between 1 and 2147483647"),
 * so a task created without one could never be completed.
 */
async function nextTaskPriority(client: CwManageClient, tasksPath: string): Promise<number> {
  const last = await client.get<{ priority?: number }[]>(tasksPath, {
    page: 1,
    pageSize: 1,
    orderBy: "priority desc",
  });
  return Math.min((last?.[0]?.priority ?? 0) + 1, MAX_PRIORITY);
}

type PatchOp = { op: "replace"; path: string; value: unknown };

export function registerTicketTaskTools(server: McpServer, client: CwManageClient) {
  server.tool(
    "cw_get_ticket_tasks",
    "List the tasks (checklist items) on a service or project ticket, one page at a time (default: page 1, 25 results). Records include id, notes, closedFlag, priority (sort order), resolution and schedule when set.",
    {
      ticketId: z.number().int().positive().describe("Ticket ID"),
      ticketType: ticketTypeSchema,
      conditions: z.string().optional().describe("ConnectWise conditions query string (e.g. 'closedFlag = false')"),
      orderBy: z.string().optional().describe("Field to order by (default: 'priority asc')"),
      page: z.number().int().positive().optional().describe("Page number (default: 1)"),
      pageSize: z.number().int().positive().max(1000).optional().describe("Results per page (default: 25, max: 1000)"),
    },
    READ_ONLY,
    async ({ ticketId, ticketType, conditions, orderBy, page, pageSize }) => {
      const result = await client.get(ticketTasksPath(ticketType, ticketId), {
        page: page ?? 1,
        pageSize: pageSize ?? 25,
        conditions,
        orderBy: orderBy ?? "priority asc",
      });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_add_ticket_task",
    "WRITE. Add a task (checklist item) to a service or project ticket (POST /{service|project}/tickets/{ticketId}/tasks). The task starts open unless closedFlag is true. Returns the created task.",
    {
      ticketId: z.number().int().positive().describe("Ticket ID"),
      ticketType: ticketTypeSchema,
      notes: z.string().trim().min(1).max(1000).describe("Task text"),
      priority: z
        .number()
        .int()
        .min(1)
        .max(MAX_PRIORITY)
        .optional()
        .describe("Sort order on the ticket (1 or higher, lower is first). Omit to place it after the existing tasks."),
      closedFlag: z.boolean().optional().describe("Create the task already completed (default: false)"),
      resolution: z.string().max(1000).optional().describe("Resolution text, usually set when completing the task"),
      scheduleId: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Existing schedule entry to link to the task (sent as schedule.id)"),
    },
    ADDITIVE_WRITE,
    async ({ ticketId, ticketType, notes, priority, closedFlag, resolution, scheduleId }) => {
      const path = ticketTasksPath(ticketType, ticketId);
      const body: Record<string, unknown> = {
        notes,
        priority: priority ?? (await nextTaskPriority(client, path)),
      };
      if (closedFlag !== undefined) body.closedFlag = closedFlag;
      if (resolution !== undefined) body.resolution = resolution;
      if (scheduleId !== undefined) body.schedule = { id: scheduleId };
      const result = await client.post(path, body);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_update_ticket_task",
    "WRITE. Update a task on a service or project ticket: mark it complete (closedFlag true), reopen it (closedFlag false), or change its text, sort order or resolution. Only the fields you pass are changed (PATCH /{service|project}/tickets/{ticketId}/tasks/{taskId}). Does not delete tasks.",
    {
      ticketId: z.number().int().positive().describe("Ticket ID"),
      taskId: z.number().int().positive().describe("Task ID from cw_get_ticket_tasks"),
      ticketType: ticketTypeSchema,
      closedFlag: z.boolean().optional().describe("true marks the task complete, false reopens it"),
      notes: z.string().trim().min(1).max(1000).optional().describe("New task text"),
      priority: z
        .number()
        .int()
        .min(1)
        .max(MAX_PRIORITY)
        .optional()
        .describe("New sort order on the ticket (1 or higher). Required if the task's current priority is 0, which Manage rejects on any update."),
      resolution: z.string().max(1000).optional().describe("Resolution text"),
    },
    DESTRUCTIVE_WRITE,
    async ({ ticketId, taskId, ticketType, closedFlag, notes, priority, resolution }) => {
      const operations: PatchOp[] = [];
      if (closedFlag !== undefined) operations.push({ op: "replace", path: "closedFlag", value: closedFlag });
      if (notes !== undefined) operations.push({ op: "replace", path: "notes", value: notes });
      if (priority !== undefined) operations.push({ op: "replace", path: "priority", value: priority });
      if (resolution !== undefined) operations.push({ op: "replace", path: "resolution", value: resolution });
      if (operations.length === 0) {
        return {
          content: [{ type: "text", text: "Nothing to update: pass at least one of closedFlag, notes, priority or resolution." }],
          isError: true,
        };
      }
      const result = await client.patch(`${ticketTasksPath(ticketType, ticketId)}/${taskId}`, operations);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );
}
