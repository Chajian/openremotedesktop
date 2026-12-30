import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { actionArgs, queryArgs, requestArgs } from "./contract.js";
import type { SecretsAdapter } from "./adapter.js";
import { SecretsFault } from "./transport.js";

function success(value: object): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value as Record<string, unknown> };
}

async function invoke(work: () => Promise<object>): Promise<CallToolResult> {
  try { return success(await work()); }
  catch (error) {
    const code = error instanceof SecretsFault ? error.code : "SECRETS_UNAVAILABLE";
    return { isError: true, content: [{ type: "text", text: code }], structuredContent: { error: { code } } };
  }
}

export function registerSecretsTools(server: McpServer, adapter: SecretsAdapter): void {
  server.registerTool("odr_list_secret_actions", {
    description: "List approved Secrets actions for the current OpenRemote account.",
    inputSchema: actionArgs,
  }, (args, context) => invoke(() => adapter.actions(context.http?.authInfo, args)));
  server.registerTool("odr_request_secret_use", {
    description: "Create a one-time phone approval for a listed Secrets action. Reuse the same request key if submission is interrupted.",
    inputSchema: requestArgs,
  }, (args, context) => invoke(() => adapter.create(context.http?.authInfo, args)));
  server.registerTool("odr_get_secret_operation", {
    description: "Check the state of the original Secrets request. This never runs it.",
    inputSchema: queryArgs,
  }, ({ requestId }, context) => invoke(() => adapter.query(context.http?.authInfo, requestId)));
}
