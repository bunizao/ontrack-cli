import { fileContent, type MarkdownConverter } from "@bunizao/cli-kit/file-content";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { findOperation, runOperation } from "@bunizao/cli-kit/operations";
import * as z from "zod";

import type { OnTrackService } from "../application-core.js";
import { ontrackCatalog, projectId } from "../operations.js";
import { CliError } from "../errors.js";
import type { KeeperStatus } from "../session-keeper.js";

// The remote MCP's tools: views over OnTrackService. No Worker API here,
// so the tests drive it in Node.

export interface ToolContext {
  readonly version: string;
  /** Built per call: a session renewal can take seconds, and `session` needs none. */
  readonly service: () => Promise<OnTrackService>;
  readonly status: () => Promise<KeeperStatus>;
  /** Workers AI, which turns task sheet PDFs into Markdown; without it task_sheet says so. */
  readonly ai?: MarkdownConverter | undefined;
}

const readOnly = { readOnlyHint: true, openWorldHint: true } as const;
// The tools this server takes from the Operation catalog that ontrack/core publishes, with the
// descriptions it has always shown. task_sheet and session are its own: one converts the PDF with
// Workers AI, the other reports this server's session keeper. Writes stay off a remote server.
const CATALOG_TOOLS = ["whoami", "units", "unit", "tasks", "task", "task_sheet", "chats", "chat"] as const;

export function createOnTrackMcpServer(context: ToolContext): McpServer {
  const server = new McpServer({ name: "ontrack", version: context.version });

  for (const name of CATALOG_TOOLS) {
    if (name === "task_sheet") {
      registerTaskSheet(server, context);
      continue;
    }
    const operation = findOperation(ontrackCatalog, name)!;
    const shape = (operation.input as z.ZodObject).shape;
    server.registerTool(name, {
      description: operation.what,
      ...(Object.keys(shape).length ? { inputSchema: shape } : {}),
      // Fetching a chat marks it read in OnTrack, so it is the one tool that changes state; clients ask first.
      annotations: operation.mutates
        ? { readOnlyHint: false, destructiveHint: Boolean(operation.destructive), idempotentHint: operation.idempotent ?? false, openWorldHint: true }
        : readOnly,
    }, (input: Record<string, unknown>) => run(async () => runOperation(operation, await context.service(), input ?? {})));
  }

  server.registerTool("session", {
    description: "How this server keeps its OnTrack session: expiries, Okta renewal and the next scheduled renewal.",
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, () => run(context.status));

  return server;
}

function registerTaskSheet(server: McpServer, context: ToolContext): void {
  server.registerTool("task_sheet", {
    description: "One task's task sheet (the PDF brief: what to do, what to submit, how it is checked) as Markdown.",
    inputSchema: (findOperation(ontrackCatalog, "task_sheet")!.input as z.ZodObject<{ unit: z.ZodString; task: z.ZodString }>).shape,
    annotations: readOnly,
  }, (input) => guarded(async () => {
    const service = await context.service();
    const { bytes, ...sheet } = await service.taskSheet(await projectId(service, input.unit), input.task);
    const file = await fileContent({ name: sheet.name, mimeType: "application/pdf", bytes }, { ai: context.ai });
    const note = file.kind === "link" ? { hint: `Run \`ontrack tasks read ${input.unit} ${sheet.task}\` locally to read it.` } : {};
    return { content: [{ type: "text", text: JSON.stringify({ ...sheet, ...note }, null, 2) }, ...file.content] };
  }));
}

function run(action: () => Promise<unknown>): Promise<CallToolResult> {
  return guarded(async () => ({ content: [{ type: "text", text: JSON.stringify(await action(), null, 2) }] }));
}

async function guarded(action: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    const text = error.hint ? `${error.message}\n${error.hint}` : error.message;
    return { isError: true, content: [{ type: "text", text }] };
  }
}
