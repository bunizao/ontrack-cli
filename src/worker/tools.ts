import { fileContent, type MarkdownConverter } from "@bunizao/cli-kit/file-content";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  InitializeRequestSchema,
  isJSONRPCRequest,
  isTaskAugmentedRequestParams,
  JSONRPCMessageSchema,
  LATEST_PROTOCOL_VERSION,
  ListToolsRequestSchema,
  PingRequestSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  type CallToolResult,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { findOperation, runOperation, type Operation } from "@bunizao/cli-kit/operations";
import * as z from "zod";

import type { OnTrackService } from "../application-core.js";
import { CliError } from "../errors.js";
import { sliceTaskSheetMarkdown, splitAndCleanPages, type TaskReadSliceOptions } from "../markdown-slice.js";
import { ontrackCatalog, projectId } from "../operations.js";
import {
  serializeMcpChat,
  serializeMcpChats,
  serializeMcpTask,
  serializeMcpTasks,
  serializeMcpUnit,
  stripNullDefaults,
} from "../serialize.js";
import type { KeeperStatus } from "../session-keeper.js";
import type { TaskDefinition, Unit } from "../types.js";
import { CachedWorkerService, type WaitUntil, type WorkerReadCache } from "./cache.js";

// The remote MCP's tools: views over OnTrackService. No Worker API here,
// so the tests drive it in Node.

export interface ToolContext {
  readonly version: string;
  /** Built per call: a session renewal can take seconds, and `session` needs none. */
  readonly service: () => Promise<OnTrackService>;
  readonly status: () => Promise<KeeperStatus>;
  /** Workers AI, which turns task sheet PDFs into Markdown; without it task_sheet says so. */
  readonly ai?: MarkdownConverter | undefined;
  /** Optional isolate + Cache API cache shared across MCP tool calls. */
  readonly cache?: WorkerReadCache | undefined;
  readonly waitUntil?: WaitUntil | undefined;
}

const readOnly: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };
// The tools this server takes from the Operation catalog that ontrack/core publishes, with the
// descriptions it has always shown. task_sheet and session are its own: one converts the PDF with
// Workers AI, the other reports this server's session keeper. Writes stay off a remote server.
const CATALOG_TOOLS = ["whoami", "units", "unit", "tasks", "task", "task_sheet", "chats", "chat"] as const;
const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;
const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store" } as const;

interface CompiledToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: ToolAnnotations;
  readonly execution: { readonly taskSupport: "forbidden" };
}

interface CompiledTool {
  readonly descriptor: CompiledToolDescriptor;
  readonly schema: z.ZodObject;
  readonly execute: (context: ToolContext, input: Record<string, unknown>) => Promise<CallToolResult>;
}

interface ToolRegistry {
  readonly toolsList: { readonly tools: readonly CompiledToolDescriptor[] };
  readonly byName: ReadonlyMap<string, CompiledTool>;
}

interface TaskSheetToolInput {
  readonly unit: string;
  readonly task: string;
  readonly outline?: boolean | undefined;
  readonly section?: string | undefined;
  readonly pages?: string | undefined;
}

function mcpSchemaFor(name: (typeof CATALOG_TOOLS)[number], base: z.ZodObject): z.ZodObject {
  if (name === "task_sheet") {
    return base.extend({
      outline: z.boolean().optional().describe("Return section outline only"),
      section: z.string().min(1).optional().describe("Return matching section(s) only"),
      pages: z.string().min(1).optional().describe("Page number or range, e.g. 1-3"),
    });
  }
  if (name === "chats") {
    return base.extend({
      unread_only: z.boolean().optional().describe("Keep only tasks with unread comments"),
    });
  }
  if (name === "chat") {
    return base.extend({
      limit: z.number().int().min(1).optional().describe("Return only the most recent N comments"),
    });
  }
  return base;
}

function findCachedTaskDef(unit: Unit, reference: string): TaskDefinition | undefined {
  const normalized = reference.trim().toLowerCase();
  const byAbbr = unit.task_definitions.find((candidate) => candidate.abbreviation.toLowerCase() === normalized);
  if (byAbbr) return byAbbr;
  if (/^\d+$/u.test(normalized)) {
    const numericId = Number(normalized);
    return unit.task_definitions.find((candidate) => candidate.id === numericId);
  }
  return undefined;
}

function cacheBinding(service: OnTrackService): { readonly cache: WorkerReadCache; readonly namespace: string; readonly service: CachedWorkerService } | undefined {
  if (service instanceof CachedWorkerService && service.cacheNamespace.trim().length > 0 && service.canUseCache()) {
    return { cache: service.workerCache, namespace: service.cacheNamespace, service };
  }
  return undefined;
}

function sliceOptionsFrom(input: TaskSheetToolInput): TaskReadSliceOptions | undefined {
  if (input.outline === undefined && input.section === undefined && input.pages === undefined) return undefined;
  return {
    ...(input.outline !== undefined ? { outline: input.outline } : {}),
    ...(input.section !== undefined ? { section: input.section } : {}),
    ...(input.pages !== undefined ? { pages: input.pages } : {}),
  };
}

function renderTaskSheetResult(
  sheet: Record<string, unknown>,
  content: CallToolResult["content"],
  sliceOpts: TaskReadSliceOptions | undefined,
  markdown?: string,
  pageTexts?: readonly string[],
  paginated?: boolean,
): CallToolResult {
  if (sliceOpts && markdown !== undefined) {
    const sliced = sliceTaskSheetMarkdown(markdown, sliceOpts, {
      title: typeof sheet.name === "string" ? sheet.name : undefined,
      pages: paginated === true ? pageTexts?.length : undefined,
      pageTexts: paginated === true ? pageTexts : undefined,
      hasWrapperTitle: false,
      paginated: paginated === true,
    });
    return { content: [{ type: "text", text: JSON.stringify(sheet) }, { type: "text", text: sliced }] };
  }
  return { content: [{ type: "text", text: JSON.stringify(sheet) }, ...content] };
}

function executeTaskSheet(context: ToolContext, input: TaskSheetToolInput): Promise<CallToolResult> {
  return guarded(async () => {
    const sliceOpts = sliceOptionsFrom(input);
    if (sliceOpts?.outline && (sliceOpts.section || sliceOpts.pages)) {
      throw new CliError("usage", "--outline cannot be combined with --section or --pages.");
    }
    const service = await context.service();
    const resolvedProjectId = await projectId(service, input.unit);
    const binding = cacheBinding(service);
    const nsGen = binding?.cache.namespaceGeneration(binding.namespace);

    // Zero-RTT fast path when both unit metadata and converted task-sheet Markdown are cached.
    // If `pages` was requested on a legacy cached entry with unknown pagination state (`paginated === undefined`),
    // fall through to reconvert once so raw converter page boundaries are checked accurately.
    if (binding && context.ai) {
      const knownUnitId = service instanceof CachedWorkerService
        ? await service.resolveKnownUnitId(resolvedProjectId)
        : binding.cache.knownUnitId(binding.namespace, resolvedProjectId);
      if (knownUnitId !== undefined) {
        const cachedUnit = await binding.cache.getUnit(binding.namespace, knownUnitId);
        const definition = cachedUnit ? findCachedTaskDef(cachedUnit, input.task) : undefined;
        if (cachedUnit && definition && definition.has_task_sheet !== false) {
          const cachedSheet = await binding.cache.getTaskSheet(binding.namespace, cachedUnit.id, definition.id);
          const needsPageProbe = Boolean(sliceOpts?.pages) && cachedSheet?.paginated === undefined;
          if (cachedSheet && cachedSheet.verifiedProjects.includes(resolvedProjectId) && !needsPageProbe) {
            const sheet = {
              project_id: resolvedProjectId,
              unit_id: cachedUnit.id,
              task_definition_id: definition.id,
              task: definition.abbreviation,
              name: `${cachedUnit.code}-${definition.abbreviation}.pdf`,
            };
            return renderTaskSheetResult(
              sheet,
              cachedSheet.content,
              sliceOpts,
              cachedSheet.markdown,
              cachedSheet.pageTexts,
              cachedSheet.paginated,
            );
          }
        }
      }
    }

    const { unit_code: _unitCode, ...sheet } = await service.taskSheetMeta(resolvedProjectId, input.task);
    if (binding && context.ai && binding.service.canUseCache()) {
      const cachedSheet = await binding.cache.getTaskSheet(binding.namespace, sheet.unit_id, sheet.task_definition_id);
      const needsPageProbe = Boolean(sliceOpts?.pages) && cachedSheet?.paginated === undefined;
      if (cachedSheet && !needsPageProbe) {
        if (!cachedSheet.verifiedProjects.includes(resolvedProjectId) && await binding.service.canPopulateCache()) {
          binding.cache.setTaskSheet(binding.namespace, sheet.unit_id, sheet.task_definition_id, {
            content: cachedSheet.content,
            markdown: cachedSheet.markdown,
            pageTexts: cachedSheet.pageTexts,
            paginated: cachedSheet.paginated,
            verifiedProjects: [...cachedSheet.verifiedProjects, resolvedProjectId],
          }, context.waitUntil, nsGen);
        }
        return renderTaskSheetResult(
          sheet,
          cachedSheet.content,
          sliceOpts,
          cachedSheet.markdown,
          cachedSheet.pageTexts,
          cachedSheet.paginated,
        );
      }
    }

    const download = await service.downloadValidatedTaskSheet(sheet.unit_id, sheet.task_definition_id, sheet.task);
    // Capture raw converter Markdown BEFORE fileContent can strip `<!-- PAGE_BREAK -->` comments.
    let rawAiMarkdown: string | undefined;
    const capturingAi: MarkdownConverter | undefined = context.ai
      ? {
          async toMarkdown(inputFile, options) {
            const result = await context.ai!.toMarkdown(inputFile, options);
            if (result.format !== "error" && typeof result.data === "string") {
              rawAiMarkdown = result.data;
            }
            return result;
          },
        }
      : undefined;
    const file = await fileContent({ name: sheet.name, mimeType: "application/pdf", bytes: download.bytes }, { ai: capturingAi });
    let normalizedContent = file.content;
    let cleanedMarkdown: string | undefined;
    let pageTexts: readonly string[] | undefined;
    let paginated: boolean | undefined;

    if (file.kind === "markdown" && file.content[0]?.type === "text") {
      const split = splitAndCleanPages(rawAiMarkdown ?? file.content[0].text);
      if (split.markdown) {
        cleanedMarkdown = split.markdown;
        paginated = split.hasPageBoundaries;
        pageTexts = split.hasPageBoundaries ? split.pageTexts : undefined;
        normalizedContent = [{ type: "text", text: split.markdown }, ...file.content.slice(1)];
      }
    }

    if (binding && file.kind !== "link" && await binding.service.canPopulateCache()) {
      binding.cache.setTaskSheet(binding.namespace, sheet.unit_id, sheet.task_definition_id, {
        content: normalizedContent,
        markdown: cleanedMarkdown,
        pageTexts,
        paginated,
        verifiedProjects: [resolvedProjectId],
      }, context.waitUntil, nsGen);
    }

    if (file.kind === "link") {
      const note = { hint: `Run \`ontrack tasks read ${input.unit} ${sheet.task}\` locally to read it.` };
      return { content: [{ type: "text", text: JSON.stringify({ ...sheet, ...note }) }, ...normalizedContent] };
    }
    return renderTaskSheetResult(sheet, normalizedContent, sliceOpts, cleanedMarkdown, pageTexts, paginated);
  });
}

function serializeCatalogOutput(name: string, output: unknown, input: Record<string, unknown>): unknown {
  if (name === "unit") return serializeMcpUnit(output);
  if (name === "tasks") return serializeMcpTasks(output);
  if (name === "task") return serializeMcpTask(output);
  if (name === "chats") {
    return serializeMcpChats(output, { unreadOnly: input.unread_only === true });
  }
  if (name === "chat") {
    const limit = typeof input.limit === "number" ? input.limit : undefined;
    return serializeMcpChat(output, limit === undefined ? undefined : { limit });
  }
  return stripNullDefaults(output);
}

function executeCatalogOperation(
  operation: Operation<OnTrackService>,
  context: ToolContext,
  input: Record<string, unknown>,
): Promise<CallToolResult> {
  return run(async () => {
    const service = await context.service();
    const { unread_only: _unreadOnly, limit: _limit, ...operationInput } = input ?? {};
    const output = await runOperation(operation, service, operationInput);
    return serializeCatalogOutput(operation.name, output, input ?? {});
  });
}

function compileInputSchema(schema: z.ZodObject): Record<string, unknown> {
  const shape = schema.shape;
  if (Object.keys(shape).length === 0) {
    return { type: "object", properties: {} };
  }
  const raw = z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as Record<string, unknown>;
  const { $schema: _schema, additionalProperties: _drop, ...cleaned } = raw;
  return cleaned;
}

let cachedRegistry: ToolRegistry | undefined;

function getToolRegistry(): ToolRegistry {
  if (cachedRegistry) return cachedRegistry;
  const descriptors: CompiledToolDescriptor[] = [];
  const byName = new Map<string, CompiledTool>();

  for (const name of CATALOG_TOOLS) {
    const operation = findOperation(ontrackCatalog, name)!;
    const schema = mcpSchemaFor(name, operation.input as z.ZodObject);
    if (name === "task_sheet") {
      const descriptor: CompiledToolDescriptor = {
        name,
        description: "One task's task sheet (the PDF brief: what to do, what to submit, how it is checked) as Markdown.",
        inputSchema: compileInputSchema(schema),
        annotations: readOnly,
        execution: { taskSupport: "forbidden" },
      };
      descriptors.push(descriptor);
      byName.set(name, {
        descriptor,
        schema,
        execute: (context, input) => executeTaskSheet(context, input as unknown as TaskSheetToolInput),
      });
      continue;
    }
    const annotations: ToolAnnotations = operation.mutates
      ? { readOnlyHint: false, destructiveHint: Boolean(operation.destructive), idempotentHint: operation.idempotent ?? false, openWorldHint: true }
      : readOnly;
    const descriptor: CompiledToolDescriptor = {
      name,
      description: operation.what,
      inputSchema: compileInputSchema(schema),
      annotations,
      execution: { taskSupport: "forbidden" },
    };
    descriptors.push(descriptor);
    byName.set(name, {
      descriptor,
      schema,
      execute: (context, input) => executeCatalogOperation(operation, context, input),
    });
  }

  const sessionDescriptor: CompiledToolDescriptor = {
    name: "session",
    description: "How this server keeps its OnTrack session: expiries, Okta renewal and the next scheduled renewal.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    execution: { taskSupport: "forbidden" },
  };
  descriptors.push(sessionDescriptor);
  byName.set("session", {
    descriptor: sessionDescriptor,
    schema: z.object({}),
    execute: (context) => run(context.status),
  });

  cachedRegistry = { toolsList: { tools: descriptors }, byName };
  return cachedRegistry;
}

export function createOnTrackMcpServer(context: ToolContext): McpServer {
  const server = new McpServer({ name: "ontrack", version: context.version });

  for (const name of CATALOG_TOOLS) {
    const operation = findOperation(ontrackCatalog, name)!;
    const schema = mcpSchemaFor(name, operation.input as z.ZodObject);
    if (name === "task_sheet") {
      server.registerTool("task_sheet", {
        description: "One task's task sheet (the PDF brief: what to do, what to submit, how it is checked) as Markdown.",
        inputSchema: schema.shape,
        annotations: readOnly,
      }, (input: Record<string, unknown>) => executeTaskSheet(context, input as unknown as TaskSheetToolInput));
      continue;
    }
    const shape = schema.shape;
    server.registerTool(name, {
      description: operation.what,
      ...(Object.keys(shape).length ? { inputSchema: shape } : {}),
      // Fetching a chat marks it read in OnTrack, so it is the one tool that changes state; clients ask first.
      annotations: operation.mutates
        ? { readOnlyHint: false, destructiveHint: Boolean(operation.destructive), idempotentHint: operation.idempotent ?? false, openWorldHint: true }
        : readOnly,
    }, (input: Record<string, unknown>) => executeCatalogOperation(operation, context, input));
  }

  server.registerTool("session", {
    description: "How this server keeps its OnTrack session: expiries, Okta renewal and the next scheduled renewal.",
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, () => run(context.status));

  return server;
}

function jsonRpcResult(id: string | number, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200, headers: JSON_HEADERS });
}

function jsonRpcError(status: number, code: number, message: string, id: string | number | null = null): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id }), { status, headers: JSON_HEADERS });
}

function isJsonMediaType(header: string | null): boolean {
  if (!header) return false;
  const mediaType = header.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function validateProtocolVersionHeader(request: Request): Response | undefined {
  const protocolVersion = request.headers.get("mcp-protocol-version");
  if (protocolVersion !== null && !SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)) {
    return jsonRpcError(
      400,
      -32000,
      `Bad Request: Unsupported protocol version: ${protocolVersion} (supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`,
    );
  }
  return undefined;
}

async function readBoundedRequestBody(
  request: Request,
  maxBytes: number,
): Promise<{ readonly tooLarge: true } | { readonly tooLarge: false; readonly text: string }> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { tooLarge: true };
  }
  if (request.body === null) {
    return { tooLarge: false, text: "" };
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { tooLarge: true };
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return { tooLarge: false, text: text + decoder.decode() };
}

/**
 * Stateless MCP Streamable HTTP handler backed by the isolate's pre-compiled tool registry.
 * Avoids instantiating `new McpServer(...)` and re-running Zod-to-JSON-Schema on every POST
 * for valid `initialize`, `ping`, `tools/list`, `tools/call`, and notifications, falling back to
 * `WebStandardStreamableHTTPServerTransport` for batches, task-augmented requests, or other methods.
 */
export async function handleStatelessMcpRequest(request: Request, context: ToolContext): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ error: "method_not_allowed" }, { status: 405, headers: { allow: "POST" } });
  }
  const accept = request.headers.get("accept")?.toLowerCase();
  if (!accept?.includes("application/json") || !accept.includes("text/event-stream")) {
    return jsonRpcError(406, -32000, "Not Acceptable: Client must accept both application/json and text/event-stream");
  }
  if (!isJsonMediaType(request.headers.get("content-type"))) {
    return jsonRpcError(415, -32000, "Unsupported Media Type: Content-Type must be application/json");
  }
  let parsedBody: unknown;
  try {
    const body = await readBoundedRequestBody(request, MAX_MCP_BODY_BYTES);
    if (body.tooLarge) {
      return jsonRpcError(413, -32000, `Payload Too Large: Request body must not exceed ${MAX_MCP_BODY_BYTES} bytes`);
    }
    parsedBody = JSON.parse(body.text);
  } catch {
    return jsonRpcError(400, -32700, "Parse error: Invalid JSON");
  }

  if (!Array.isArray(parsedBody)) {
    const envelope = JSONRPCMessageSchema.safeParse(parsedBody);
    if (!envelope.success) {
      return jsonRpcError(400, -32700, "Parse error: Invalid JSON-RPC message");
    }
    const message = envelope.data;
    if (!isJSONRPCRequest(message)) {
      const protocolError = validateProtocolVersionHeader(request);
      if (protocolError) return protocolError;
      return new Response(null, { status: 202 });
    }

    const id = message.id;
    const method = message.method;
    if (method === "initialize") {
      const validated = InitializeRequestSchema.safeParse(message);
      if (validated.success && !isTaskAugmentedRequestParams(message.params)) {
        const requested = validated.data.params.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : LATEST_PROTOCOL_VERSION;
        return jsonRpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "ontrack", version: context.version },
        });
      }
    } else {
      const protocolError = validateProtocolVersionHeader(request);
      if (protocolError) return protocolError;
      if (method === "ping") {
        if (PingRequestSchema.safeParse(message).success && !isTaskAugmentedRequestParams(message.params)) {
          return jsonRpcResult(id, {});
        }
      } else if (method === "tools/list") {
        if (ListToolsRequestSchema.safeParse(message).success && !isTaskAugmentedRequestParams(message.params)) {
          return jsonRpcResult(id, getToolRegistry().toolsList);
        }
      } else if (method === "tools/call") {
        const parsedCall = CallToolRequestSchema.safeParse(message);
        if (
          parsedCall.success
          && parsedCall.data.params.task === undefined
          && !isTaskAugmentedRequestParams(message.params)
        ) {
          const tool = getToolRegistry().byName.get(parsedCall.data.params.name);
          if (tool) {
            const validatedArgs = tool.schema.safeParse(parsedCall.data.params.arguments ?? {});
            if (validatedArgs.success) {
              try {
                const result = await tool.execute(context, validatedArgs.data as Record<string, unknown>);
                return jsonRpcResult(id, result);
              } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                return jsonRpcResult(id, { isError: true, content: [{ type: "text", text: detail }] });
              }
            }
          }
        }
      }
    }
  }

  // Fallback for batches, task-augmented requests, malformed method params, unknown tools, or other methods.
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  const server = createOnTrackMcpServer(context);
  await server.connect(transport);
  return transport.handleRequest(request, { parsedBody });
}

function run(action: () => Promise<unknown>): Promise<CallToolResult> {
  return guarded(async () => ({ content: [{ type: "text", text: JSON.stringify(await action()) }] }));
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
