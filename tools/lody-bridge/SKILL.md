---
tags:
  - skill
---

# Lody Coding Agent Workflow

Use this skill when the user wants to inspect repositories, delegate coding/investigation tasks to Lody, check running Lody sessions, or read Lody results through the connected `lody` MCP server (`mcp_lody__*` tools).

## Workflow

1. **Discover exact options before dispatching**:
   - Call `mcp_lody__list_options` to retrieve the exact registered `localProjects`, `repos`, `agentRoles`, and `agentConfigs`.
   - Never guess a project name, role name, or agent config name when `list_options` can confirm it.
2. **Respect space defaults**:
   - If the current Space's `.agent` rules or docs specify a default `localProject`, `repo`, `worktree: true`, `agentRole`, or `model`, apply those defaults unless the user overrides them.
   - Prefer `worktree: true` when dispatching to a `localProject` so work stays isolated from the user's main checkout.
3. **Dispatch asynchronously**:
   - Call `mcp_lody__dispatch` with a clear, self-contained `prompt` (include relevant context from the current Orbia task or linked docs).
   - If the response has `callbackScheduled: true`, **do NOT poll `read_session` in a loop**: immediately tell the user the `sessionId`, bound target, and chosen role/model, and let them know the final result will be pushed back into this conversation automatically when Lody finishes.
4. **Follow up and read results**:
   - Use `mcp_lody__list_sessions` to list active/recent sessions.
   - Use `mcp_lody__read_session` with `sessionId` to inspect current status and read the assistant's final reply.
   - To send a follow-up instruction to the same coding session, call `mcp_lody__dispatch` with `sessionId` and the new `prompt`.
   - Use `mcp_lody__cancel_session` if the user asks to stop a running turn.
