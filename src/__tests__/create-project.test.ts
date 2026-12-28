import { describe, expect, it } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CwManageClient } from "../api-client.js";
import { registerProjectTools } from "../tools/projects.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;

function setup() {
  const tools = new Map<string, { schema: Record<string, z.ZodTypeAny>; handler: Handler }>();
  const server = {
    tool(name: string, _d: string, schema: Record<string, z.ZodTypeAny>, a: unknown, h?: unknown) {
      tools.set(name, { schema, handler: (typeof a === "function" ? a : h) as Handler });
    },
  };
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  const client = {
    async post(path: string, body: Record<string, unknown>) {
      posts.push({ path, body });
      return { id: 1, ...body };
    },
  };
  registerProjectTools(server as unknown as McpServer, client as unknown as CwManageClient);
  const tool = tools.get("cw_create_project")!;
  // Validate like the MCP SDK does: unknown keys are stripped, required keys enforced.
  const call = (args: Record<string, unknown>) => tool.handler(z.object(tool.schema).parse(args));
  return { tool, posts, call };
}

const BASE = {
  name: "Example project",
  boardId: 5,
  companyId: 42,
  estimatedStart: "2027-01-04T00:00:00Z",
  estimatedEnd: "2027-03-31T00:00:00Z",
};

describe("cw_create_project", () => {
  it("sends billingMethod and the dates ConnectWise requires", async () => {
    const { posts, call } = setup();
    await call({ ...BASE, billingMethod: "ActualRates" });
    expect(posts).toHaveLength(1);
    expect(posts[0].path).toBe("/project/projects");
    expect(posts[0].body).toMatchObject({
      name: BASE.name,
      board: { id: 5 },
      company: { id: 42 },
      billingMethod: "ActualRates",
      estimatedStart: BASE.estimatedStart,
      estimatedEnd: BASE.estimatedEnd,
    });
  });

  it("passes fixed-fee amount, type and contact as CW references", async () => {
    const { posts, call } = setup();
    await call({ ...BASE, billingMethod: "FixedFee", billingAmount: 0, budgetHours: 40, typeId: 3, contactId: 77 });
    expect(posts[0].body).toMatchObject({ billingMethod: "FixedFee", billingAmount: 0, budgetHours: 40, type: { id: 3 }, contact: { id: 77 } });
  });

  it("rejects a call without billingMethod instead of sending a request CW will refuse", () => {
    const { posts, call } = setup();
    expect(() => call({ ...BASE })).toThrow();
    expect(posts).toHaveLength(0);
  });

  it("rejects an unknown billing method", () => {
    const { call } = setup();
    expect(() => call({ ...BASE, billingMethod: "Hourly" })).toThrow();
  });
});
