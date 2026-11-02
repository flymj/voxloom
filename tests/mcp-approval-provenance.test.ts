import { expect, test } from "bun:test"
import { executeInboundTool, type InboundToolContext } from "../src/mcp/inbound/execute.ts"
import type { PersonalToolsService } from "../src/accounts/personal-tools/service.ts"

function context(selfApproval: "self" | "mcp"): { context: InboundToolContext; decided: string[] } {
  const decided: string[] = []
  const task = {
    approvals: [],
    selfApprovals: selfApproval === "self" ? [{ approvalId: "approval-self" }] : [],
    mcpApprovals: selfApproval === "mcp" ? [{ approvalId: "approval-mcp" }] : [],
  }
  const service = {
    task: async () => task,
    decideApproval: async (_userId: string, _taskId: string, approvalId: string) => { decided.push(approvalId); return task },
  } as unknown as PersonalToolsService
  return { decided, context: {
    principal: { userId: "user-1", displayName: "user" },
    agents: { list: () => [], get: () => null },
    service,
  } }
}

test.each(["self", "mcp"] as const)("%s approval is host-only and cannot be decided through MCP", async (kind) => {
  const f = context(kind)
  const approvalId = kind === "self" ? "approval-self" : "approval-mcp"
  const result = await executeInboundTool("approve_task", {
    taskId: "task-1", approvalId, expectedRevision: 1, decision: "approve",
  }, f.context)
  expect(result.isError).toBe(true)
  expect(result.payload).toMatchObject({ code: "confirmation_required" })
  expect(f.decided).toEqual([])
})
