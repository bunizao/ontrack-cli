import assert from "node:assert/strict";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { LATEST_PROTOCOL_VERSION, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { OnTrackService } from "../src/application-core.js";
import { CliError } from "../src/errors.js";
import { HttpClient } from "../src/http.js";
import { OnTrackClient } from "../src/ontrack.js";
import type { KeeperStatus } from "../src/session-keeper.js";
import { createClock } from "../src/time.js";
import { cacheNamespace, CachedWorkerService, WorkerReadCache } from "../src/worker/cache.js";
import { createOnTrackMcpServer, handleStatelessMcpRequest, type ToolContext } from "../src/worker/tools.js";

const BASE_URL = "https://school.example.edu";
const PROJECTS = [
  { id: 5183, unit: { id: 15, code: "FIT1061", name: "AI" } },
  { id: 6200, unit: { id: 16, code: "FIT1045", name: "Algorithms" } },
];
const PDF = new TextEncoder().encode("%PDF-1.4\n");
const STATUS: KeeperStatus = {
  username: "student",
  access_token_expiry: "2026-11-19T12:00:00.000Z",
  refresh_expires_at: "2026-11-26T05:00:00.000Z",
  okta: true,
  okta_blocked: null,
  okta_next_attempt_at: null,
  next_alarm_at: "2026-11-24T05:00:00.000Z",
};

function service(): OnTrackService {
  const http = new HttpClient({
    baseUrl: BASE_URL,
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/projects") return Response.json(PROJECTS);
      if (url.pathname === "/api/projects/5183") return Response.json({ ...PROJECTS[0], tasks: [{ id: 21, task_definition_id: 27, status: "not_started" }] });
      if (url.pathname === "/api/units/15") return Response.json({
        id: 15,
        code: "FIT1061",
        name: "AI",
        task_definitions: [{ id: 27, abbreviation: "1.1P", name: "Search", has_task_sheet: true }],
      });
      if (url.pathname === "/api/units/15/task_definitions/27/task_pdf") {
        return new Response(PDF, { headers: { "Content-Type": "application/pdf", "Content-Disposition": "attachment; filename=FIT1061-1.1P.pdf" } });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  return new OnTrackService({ current: { baseUrl: BASE_URL, username: "student" } }, new OnTrackClient(http), createClock("2026-11-19T02:00:00Z"));
}

async function connect(context: Partial<ToolContext> = {}): Promise<Client> {
  const server = createOnTrackMcpServer({ version: "0.0.0-test", service: async () => service(), status: async () => STATUS, ...context });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

function text(result: unknown): string {
  const content = (result as CallToolResult).content[0];
  assert.equal(content?.type, "text");
  return content.text;
}

export async function test_remote_mcp_marks_only_chat_history_as_changing_state(): Promise<void> {
  const { tools } = await (await connect()).listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["chat", "chats", "session", "task", "task_sheet", "tasks", "unit", "units", "whoami"]);
  // Reading a task's comments marks them read in OnTrack, so clients must ask first.
  const changing = tools.filter((tool) => tool.annotations?.readOnlyHint !== true);
  assert.deepEqual(changing.map((tool) => [tool.name, tool.annotations?.destructiveHint]), [["chat", false]]);
  assert.deepEqual(Object.keys(tools.find((tool) => tool.name === "chats")?.inputSchema.properties ?? {}), ["unit"]);
}

export async function test_remote_mcp_units_returns_the_project_list_as_json(): Promise<void> {
  const result = await (await connect()).callTool({ name: "units", arguments: {} });
  assert.notEqual(result.isError, true);
  const units = JSON.parse(text(result)) as Array<{ id: number }>;
  assert.deepEqual(units.map((unit) => unit.id), [5183, 6200]);
}

export async function test_remote_mcp_reports_an_unknown_unit_as_a_tool_error(): Promise<void> {
  const result = await (await connect()).callTool({ name: "task", arguments: { unit: "FIT9999", task: "1.1P" } });
  assert.equal(result.isError, true);
  assert.match(text(result), /No unit matches FIT9999\. Your units: FIT1061, FIT1045/u);
}

export async function test_remote_mcp_passes_a_session_error_and_its_hint_to_the_client(): Promise<void> {
  const lapsed = new CliError("auth", "The OnTrack session has lapsed and this Worker has no Okta credentials.", undefined,
    "Run `ontrack mcp deploy` to store them.");
  const result = await (await connect({ service: async () => { throw lapsed; } })).callTool({ name: "whoami", arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(text(result), `${lapsed.message}\n${lapsed.hint}`);
}

export async function test_remote_mcp_session_tool_needs_no_ontrack_session(): Promise<void> {
  const client = await connect({ service: async () => { throw new Error("must not be called"); } });
  const result = await client.callTool({ name: "session", arguments: {} });
  assert.deepEqual(JSON.parse(text(result)), STATUS);
}

export async function test_remote_mcp_task_sheet_returns_the_pdf_as_markdown(): Promise<void> {
  const calls: Array<{ name: string; type: string; size: number }> = [];
  const ai = {
    async toMarkdown(file: { name: string; blob: Blob }) {
      calls.push({ name: file.name, type: file.blob.type, size: file.blob.size });
      return { format: "markdown", data: "# FIT1061-1.1P.pdf\n\nSearch a maze." };
    },
  };
  const result = await (await connect({ ai })).callTool({ name: "task_sheet", arguments: { unit: "FIT1061", task: "1.1p" } });
  assert.notEqual(result.isError, true);
  assert.deepEqual(JSON.parse(text(result)), { project_id: 5183, unit_id: 15, task_definition_id: 27, task: "1.1P", name: "FIT1061-1.1P.pdf" });
  assert.deepEqual((result as CallToolResult).content[1], { type: "text", text: "# FIT1061-1.1P.pdf\n\nSearch a maze." });
  assert.deepEqual(calls, [{ name: "FIT1061-1.1P.pdf", type: "application/pdf", size: PDF.byteLength }]);
}

export async function test_remote_mcp_task_sheet_without_workers_ai_points_to_the_cli(): Promise<void> {
  const result = await (await connect()).callTool({ name: "task_sheet", arguments: { unit: "FIT1061", task: "1.1P" } });
  assert.notEqual(result.isError, true);
  assert.equal(JSON.parse(text(result)).hint, "Run `ontrack tasks read FIT1061 1.1P` locally to read it.");
  assert.deepEqual((result as CallToolResult).content.slice(1), [
    { type: "text", text: "This server cannot convert FIT1061-1.1P.pdf to text. Download it with the local CLI." },
  ]);
}

export async function test_remote_mcp_worker_cache_reuses_projects_units_and_task_sheet_and_invalidates_on_chat(): Promise<void> {
  const hits: string[] = [];
  let aiCalls = 0;
  let currentToken = "secret-v1";
  let commentsPayload: Array<Record<string, unknown>> = [];
  const edgeStore = new Map<string, Response>();
  const pendingWrites: Promise<unknown>[] = [];
  const edgeCache = {
    async match(key: string) { return edgeStore.get(key)?.clone(); },
    async put(key: string, response: Response) { edgeStore.set(key, response.clone()); },
  };
  const waitUntil = (promise: Promise<unknown>) => { pendingWrites.push(promise); };
  const cache = new WorkerReadCache({ edgeCache });
  const makeService = async () => {
    const namespace = await cacheNamespace(BASE_URL, "student", "owner-token");
    const http = new HttpClient({
      baseUrl: BASE_URL,
      credentials: { username: "student", accessToken: currentToken },
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : input);
        hits.push(url.pathname);
        if (url.pathname === "/api/projects") return Response.json(PROJECTS);
        if (url.pathname === "/api/projects/5183") {
          return Response.json({ ...PROJECTS[0], tasks: [{ id: 21, task_definition_id: 27, status: "not_started" }] });
        }
        if (url.pathname === "/api/units/15") {
          return Response.json({
            id: 15,
            code: "FIT1061",
            name: "AI",
            task_definitions: [{ id: 27, abbreviation: "1.1P", name: "Search", has_task_sheet: true }],
          });
        }
        if (url.pathname === "/api/units/15/task_definitions/27/task_pdf") {
          return new Response(PDF, { headers: { "Content-Type": "application/pdf", "Content-Disposition": "attachment; filename=FIT1061-1.1P.pdf" } });
        }
        if (url.pathname === "/api/projects/5183/task_def_id/27/comments") {
          return Response.json(commentsPayload);
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    return new CachedWorkerService(
      { current: { baseUrl: BASE_URL, username: "student" } },
      new OnTrackClient(http),
      createClock("2026-11-19T02:00:00Z"),
      cache,
      namespace,
      waitUntil,
    );
  };
  const ai = {
    async toMarkdown() {
      aiCalls += 1;
      return { format: "markdown", data: "# FIT1061-1.1P.pdf\n\nCached in Worker." };
    },
  };
  const client = await connect({ service: makeService, ai, cache, waitUntil });

  // First call: populates projects, unit, and converted task_sheet cache (isolate + 12h edge cache).
  const first = await client.callTool({ name: "task_sheet", arguments: { unit: "FIT1061", task: "1.1P" } });
  await Promise.all(pendingWrites);
  assert.notEqual(first.isError, true);
  assert.equal(aiCalls, 1);
  const sheetEdgeEntry = [...edgeStore.entries()].find(([key]) => key.includes("/v1/sheets/"));
  assert.ok(sheetEdgeEntry, "task_sheet must write to edge cache via waitUntil");
  assert.equal(sheetEdgeEntry[1].headers.get("cache-control"), "public, max-age=43200");

  // Access token rotation keeps the exact same cache namespace: zero HTTP hits, zero AI conversions!
  currentToken = "secret-v2-after-refresh";
  hits.splice(0);
  const second = await client.callTool({ name: "task_sheet", arguments: { unit: "FIT1061", task: "1.1P" } });
  assert.deepEqual(second, first);
  assert.equal(aiCalls, 1);
  assert.equal(hits.length, 0, "token rotation must preserve cached Worker namespace for task_sheet");

  // Follow-up `units` hits cached projects (0 HTTP calls), while `chats` reuses cached unit/projects and fetches live project detail.
  hits.splice(0);
  await client.callTool({ name: "units", arguments: {} });
  assert.equal(hits.length, 0, "repeat units call must hit isolate projects cache with zero HTTP calls");

  hits.splice(0);
  const chat = await client.callTool({ name: "chat", arguments: { unit: "FIT1061", task: "1.1P" } });
  assert.notEqual(chat.isError, true);
  assert.ok(hits.includes("/api/projects/5183/task_def_id/27/comments"), "chat must fetch live comments");

  // Repeat `task_sheet` stays warm across chat reads (static unit + 12h edge sheet are preserved).
  hits.splice(0);
  const third = await client.callTool({ name: "task_sheet", arguments: { unit: "FIT1061", task: "1.1P" } });
  assert.deepEqual(third, first);
  assert.equal(aiCalls, 1);
  assert.equal(hits.length, 0, "static unit and task_sheet caches must remain warm after chat reads");

  // A newly arrived tutor reply appears immediately on the next `chat` call (never served from cache).
  commentsPayload = [{
    id: 99,
    comment: "Fresh tutor feedback",
    has_attachment: false,
    type: "text",
    is_new: true,
    reply_to_id: null,
    author: { id: 2, first_name: "Example", last_name: "Tutor", email: "tutor@example.invalid" },
    recipient: { id: 1, first_name: "Example", last_name: "Student", email: "student@example.invalid" },
    created_at: "2026-11-19T02:05:00Z",
    recipient_read_time: null,
  }];
  hits.splice(0);
  const chatAgain = await client.callTool({ name: "chat", arguments: { unit: "FIT1061", task: "1.1P" } });
  assert.notEqual(chatAgain.isError, true);
  assert.ok(hits.includes("/api/projects/5183/task_def_id/27/comments"), "repeat chat must always fetch live comments");
  assert.match(text(chatAgain), /Fresh tutor feedback/u);

  // Plain OnTrackService without CachedWorkerService must never fall back to a shared "default" cache namespace.
  let plainAiCalls = 0;
  const plainClient = await connect({
    cache,
    ai: {
      async toMarkdown() {
        plainAiCalls += 1;
        return { format: "markdown", data: "# Plain uncached" };
      },
    },
  });
  await plainClient.callTool({ name: "task_sheet", arguments: { unit: "FIT1061", task: "1.1P" } });
  await plainClient.callTool({ name: "task_sheet", arguments: { unit: "FIT1061", task: "1.1P" } });
  assert.equal(plainAiCalls, 2, "plain OnTrackService must not share an implicit default cache namespace");
}

export async function test_remote_mcp_stateless_fast_path_matches_mcp_server_protocol(): Promise<void> {
  const cache = new WorkerReadCache();
  const namespace = await cacheNamespace(BASE_URL, "student", "owner-token");
  const hitPaths: string[] = [];
  const context: ToolContext = {
    version: "0.6.0-test",
    service: async () => new CachedWorkerService(
      { current: { baseUrl: BASE_URL, username: "student" } },
      new OnTrackClient(new HttpClient({
        baseUrl: BASE_URL,
        credentials: { username: "student", accessToken: "secret" },
        fetch: async (input) => {
          const url = new URL(input instanceof Request ? input.url : input);
          hitPaths.push(url.pathname);
          if (url.pathname === "/api/projects") return Response.json(PROJECTS);
          if (url.pathname === "/api/projects/5183") {
            return Response.json({ ...PROJECTS[0], tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it" }] });
          }
          if (url.pathname === "/api/units/15") {
            return Response.json({
              id: 15,
              code: "FIT1061",
              name: "AI",
              task_definitions: [{ id: 27, abbreviation: "1.1P", name: "Search", has_task_sheet: true }],
            });
          }
          return Response.json({ error: "not found" }, { status: 404 });
        },
      })),
      createClock("2026-11-19T02:00:00Z"),
      cache,
      namespace,
    ),
    status: async () => STATUS,
    cache,
  };

  const post = (body: unknown, headers: Record<string, string> = {}) => handleStatelessMcpRequest(
    new Request("https://mcp.example.dev/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    context,
  );

  // Header & parse validation (including case-insensitive Accept and UTF-8 body byte limit)
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { accept: "application/json" })).status, 406);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { accept: "APPLICATION/JSON, TEXT/EVENT-STREAM" })).status, 200);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { "content-type": "text/plain" })).status, 415);
  assert.equal((await post("not-json")).status, 400);
  const largeUtf8 = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "€".repeat(1_500_000) } });
  assert.ok(largeUtf8.length < 4 * 1024 * 1024, "test payload must be <4M UTF-16 code units");
  assert.equal((await post(largeUtf8)).status, 413, "body size limit must measure UTF-8 bytes");

  // id: null must be rejected as JSON-RPC -32700 Invalid JSON-RPC message (matching SDK), never 202 Accepted
  const nullIdRes = await post({ jsonrpc: "2.0", id: null, method: "ping" });
  assert.equal(nullIdRes.status, 400);
  assert.equal(((await nullIdRes.json()) as { error: { code: number } }).error.code, -32700);

  // MCP-Protocol-Version validation on non-initialize requests and notifications
  const badVerTools = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-protocol-version": "1999-01-01" });
  assert.equal(badVerTools.status, 400);
  assert.equal(((await badVerTools.json()) as { error: { code: number } }).error.code, -32000);
  const badVerNotif = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-protocol-version": "1999-01-01" });
  assert.equal(badVerNotif.status, 400);
  const goodVerPing = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { "mcp-protocol-version": "2025-03-26" });
  assert.equal(goodVerPing.status, 200);

  // initialize required params validation matches SDK (-32603)
  const invalidInit = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(invalidInit.status, 200);
  assert.equal(((await invalidInit.json()) as { error: { code: number } }).error.code, -32603);
  const emptyInit = await post({ jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal(emptyInit.status, 200);
  assert.equal(((await emptyInit.json()) as { error: { code: number } }).error.code, -32603);

  // Valid initialize + notification + ping
  const initRes = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  assert.equal(initRes.status, 200);
  const initBody = await initRes.json() as { result: { protocolVersion: string; serverInfo: { name: string; version: string }; capabilities: { tools: { listChanged: boolean } } } };
  assert.equal(initBody.result.protocolVersion, "2025-03-26");
  assert.deepEqual(initBody.result.serverInfo, { name: "ontrack", version: "0.6.0-test" });
  assert.deepEqual(initBody.result.capabilities, { tools: { listChanged: true } });

  const notifRes = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notifRes.status, 202);

  const pingBody = await (await post({ jsonrpc: "2.0", id: 2, method: "ping" })).json() as { result: Record<string, unknown> };
  assert.deepEqual(pingBody.result, {});

  // tools/list matches SDK McpServer byte-for-byte over JSON
  const sdkTools = JSON.parse(JSON.stringify((await (await connect({ version: "0.6.0-test" })).listTools()).tools));
  const fastTools = (await (await post({ jsonrpc: "2.0", id: 3, method: "tools/list" })).json() as { result: { tools: unknown[] } }).result.tools;
  assert.deepEqual(fastTools, sdkTools, "stateless fast-path tools/list must match McpServer exactly");

  // Multi-turn tools/call reuses cached static projects + units while fetching volatile project detail live.
  const t1 = await (await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "tasks", arguments: { unit: "FIT1061" } } })).json() as { result: CallToolResult };
  assert.notEqual(t1.result.isError, true);
  hitPaths.splice(0);
  const t2 = await (await post({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "task", arguments: { unit: "FIT1061", task: "1.1P" } } })).json() as { result: CallToolResult };
  assert.notEqual(t2.result.isError, true);
  assert.deepEqual(
    hitPaths,
    ["/api/projects/5183"],
    "follow-up task tool call must reuse cached projects & unit and fetch only live project detail",
  );

  // Unknown tool matches SDK CallToolResult error semantics
  const missing = await (await post({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "nonexistent", arguments: {} } })).json() as { result: CallToolResult };
  assert.equal(missing.result.isError, true);
  assert.match(text(missing.result), /Tool nonexistent not found/u);
}

export async function test_worker_cache_never_writes_under_old_namespace_after_principal_change(): Promise<void> {
  const cache = new WorkerReadCache();
  const aliceNs = await cacheNamespace(BASE_URL, "alice", "owner-token");
  const state = { current: { baseUrl: BASE_URL, username: "alice" } };
  let firstCall = true;
  const http = new HttpClient({
    baseUrl: BASE_URL,
    credentials: { username: "alice", accessToken: "old-token" },
    refresh: async () => {
      state.current = { baseUrl: BASE_URL, username: "bob" };
      return { username: "bob", accessToken: "bob-token" };
    },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (firstCall) {
        firstCall = false;
        return Response.json({ error: "expired" }, { status: 401 });
      }
      if (url.pathname === "/api/projects/5183") {
        return Response.json({ ...PROJECTS[0], tasks: [{ id: 21, task_definition_id: 27, status: "complete" }] });
      }
      if (url.pathname === "/api/units/15") {
        return Response.json({
          id: 15,
          code: "FIT1061",
          name: "Bob Private Unit",
          task_definitions: [{ id: 27, abbreviation: "1.1P", name: "Search", has_task_sheet: true }],
        });
      }
      if (url.pathname === "/api/units/15/task_definitions/27/task_pdf") {
        return new Response(PDF, { headers: { "Content-Type": "application/pdf", "Content-Disposition": "attachment; filename=FIT1061-1.1P.pdf" } });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  const cachedService = new CachedWorkerService(
    state,
    new OnTrackClient(http),
    createClock("2026-11-19T02:00:00Z"),
    cache,
    aliceNs,
  );
  const client = await connect({
    service: async () => cachedService,
    cache,
    ai: { async toMarkdown() { return { format: "markdown", data: "# Bob secret brief" }; } },
  });
  await client.callTool({ name: "task_sheet", arguments: { unit: "5183", task: "1.1P" } });
  assert.equal(cache.getProjects(aliceNs, false), undefined, "Bob's projects must never be cached under Alice's namespace");
  assert.equal(await cache.getUnit(aliceNs, 15), undefined, "Bob's unit must never be cached under Alice's namespace");
  assert.equal(await cache.getTaskSheet(aliceNs, 15, 27), undefined, "Bob's task sheet must never be cached under Alice's namespace");
}

export async function test_worker_mcp_cancels_oversized_streaming_body_without_buffering(): Promise<void> {
  let chunksPulled = 0;
  let cancelled = false;
  const oneMb = new Uint8Array(1024 * 1024).fill(0x61);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled += 1;
      if (chunksPulled > 20) {
        controller.close();
        return;
      }
      controller.enqueue(oneMb);
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request("https://mcp.example.dev/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: stream,
    duplex: "half",
  } as RequestInit);
  const response = await handleStatelessMcpRequest(request, {
    version: "0.6.0-test",
    service: async () => service(),
    status: async () => STATUS,
  });
  assert.equal(response.status, 413);
  assert.equal(cancelled, true, "oversized streaming request body must be cancelled immediately");
  assert.ok(chunksPulled <= 6, `must stop reading once >4 MiB arrives (pulled ${chunksPulled} chunks)`);
}

export async function test_worker_fast_path_matches_sdk_on_negotiation_and_validation_edge_cases(): Promise<void> {
  const context: ToolContext = {
    version: "0.6.0-test",
    service: async () => service(),
    status: async () => STATUS,
  };
  const sendFast = async (body: unknown) => {
    const res = await handleStatelessMcpRequest(
      new Request("https://mcp.example.dev/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(body),
      }),
      context,
    );
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const sendSdk = async (body: unknown) => {
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    const server = createOnTrackMcpServer(context);
    await server.connect(transport);
    const res = await transport.handleRequest(
      new Request("https://mcp.example.dev/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  // Unsupported initialize protocolVersion falls back to LATEST_PROTOCOL_VERSION (matching SDK)
  const unsupportedInit = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2099-01-01", capabilities: {}, clientInfo: { name: "t", version: "1" } },
  };
  const fastInit = await sendFast(unsupportedInit);
  const sdkInit = await sendSdk(unsupportedInit);
  assert.deepEqual(fastInit, sdkInit);
  assert.equal((fastInit.body.result as { protocolVersion: string }).protocolVersion, LATEST_PROTOCOL_VERSION);

  // Fractional id, array ping params, invalid tools/list params, task-augmented tools/call, invalid tool args
  for (const payload of [
    { jsonrpc: "2.0", id: 1.5, method: "ping" },
    { jsonrpc: "2.0", id: 2, method: "ping", params: [] },
    { jsonrpc: "2.0", id: 3, method: "tools/list", params: { cursor: 123 } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "session", arguments: {}, task: { ttl: 1000 } } },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "tasks", arguments: {} } },
  ]) {
    assert.deepEqual(await sendFast(payload), await sendSdk(payload), `parity mismatch for ${JSON.stringify(payload)}`);
  }
}

export async function test_worker_resolve_refreshes_active_before_archived_and_chat_resolves_live(): Promise<void> {
  const cache = new WorkerReadCache();
  const namespace = await cacheNamespace(BASE_URL, "student", "resolve-owner");
  let liveActive = [
    { id: 100, unit: { id: 10, code: "FIT1008", name: "CS", active: true }, target_grade: null, portfolio_available: null, user_id: null, unit_id: 10 },
    { id: 202, unit: { id: 22, code: "FIT2004", name: "Algorithms", active: true }, target_grade: null, portfolio_available: null, user_id: null, unit_id: 22 },
  ];
  let activeTaskDefId = 77;
  const hitPaths: string[] = [];

  const makeService = () => new CachedWorkerService(
    { current: { baseUrl: BASE_URL, username: "student" } },
    new OnTrackClient(new HttpClient({
      baseUrl: BASE_URL,
      credentials: { username: "student", accessToken: "secret" },
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : input);
        hitPaths.push(`${url.pathname}${url.search}`);
        if (url.pathname === "/api/projects") {
          const includeInactive = url.searchParams.get("include_inactive") === "true";
          return Response.json(includeInactive
            ? [...liveActive, { id: 101, unit: { id: 11, code: "FIT2004", name: "Algorithms Old", active: false } }]
            : liveActive);
        }
        if (url.pathname === "/api/projects/202") {
          return Response.json({ id: 202, unit: { id: 22, code: "FIT2004", name: "Algorithms" }, tasks: [{ id: 1, task_definition_id: 77, status: "working_on_it" }] });
        }
        if (url.pathname === "/api/units/22") {
          return Response.json({ id: 22, code: "FIT2004", name: "Algorithms", task_definitions: [{ id: 77, abbreviation: "1.1P", name: "Graphs", has_task_sheet: true }] });
        }
        if (url.pathname === "/api/projects/303") {
          return Response.json({ id: 303, unit: { id: 33, code: "FIT2004", name: "Algorithms S2" }, tasks: [{ id: 2, task_definition_id: activeTaskDefId, status: "working_on_it" }] });
        }
        if (url.pathname === "/api/units/33") {
          return Response.json({ id: 33, code: "FIT2004", name: "Algorithms S2", task_definitions: [{ id: activeTaskDefId, abbreviation: "1.1P", name: "Graphs S2", has_task_sheet: true }] });
        }
        if (url.pathname === `/api/projects/303/task_def_id/${activeTaskDefId}/comments`) {
          return Response.json([]);
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    })),
    createClock("2026-11-19T02:00:00Z"),
    cache,
    namespace,
  );

  // Seed stale active list missing FIT2004 + inactive list containing archived FIT2004 (101).
  cache.setProjects(namespace, false, [
    { id: 100, unit: { id: 10, code: "FIT1008", name: "CS", active: true }, target_grade: null, portfolio_available: null, user_id: null, unit_id: 10 },
  ]);
  cache.setProjects(namespace, true, [
    { id: 100, unit: { id: 10, code: "FIT1008", name: "CS", active: true }, target_grade: null, portfolio_available: null, user_id: null, unit_id: 10 },
    { id: 101, unit: { id: 11, code: "FIT2004", name: "Algorithms Old", active: false }, target_grade: null, portfolio_available: null, user_id: null, unit_id: 11 },
  ]);

  const client = await connect({ service: async () => makeService(), cache });
  const tasksRes = await client.callTool({ name: "tasks", arguments: { unit: "FIT2004" } });
  assert.notEqual(tasksRes.isError, true);
  assert.ok(hitPaths.includes("/api/projects/202"), "must refresh active projects live instead of shadowing with archived 101");
  assert.equal(hitPaths.includes("/api/projects/101"), false);

  // Now upstream switches active FIT2004 to project 303 and task definition 99; mutating `chat` must resolve both live.
  liveActive = [
    { id: 100, unit: { id: 10, code: "FIT1008", name: "CS", active: true }, target_grade: null, portfolio_available: null, user_id: null, unit_id: 10 },
    { id: 303, unit: { id: 33, code: "FIT2004", name: "Algorithms S2", active: true }, target_grade: null, portfolio_available: null, user_id: null, unit_id: 33 },
  ];
  activeTaskDefId = 99;
  hitPaths.splice(0);
  const chatRes = await client.callTool({ name: "chat", arguments: { unit: "FIT2004", task: "1.1P" } });
  assert.notEqual(chatRes.isError, true);
  assert.ok(hitPaths.includes("/api/projects/303/task_def_id/99/comments"), "mutating chat must resolve unit and task definition live");
}

export async function test_worker_invalidate_namespace_purges_edge_cache_and_bumps_generation(): Promise<void> {
  const edgeStore = new Map<string, Response>();
  const deletedUrls: string[] = [];
  const pending: Promise<unknown>[] = [];
  const waitUntil = (promise: Promise<unknown>) => { pending.push(promise); };
  const edgeWithDelete = {
    async match(key: string) { return edgeStore.get(key)?.clone(); },
    async put(key: string, response: Response) { edgeStore.set(key, response.clone()); },
    async delete(key: string) { deletedUrls.push(key); return edgeStore.delete(key); },
  };
  const cache = new WorkerReadCache({ edgeCache: edgeWithDelete });
  const ns = await cacheNamespace(BASE_URL, "alice", "owner-token");
  const sampleUnit = {
    id: 15,
    code: "FIT1061",
    name: "AI",
    my_role: "Student",
    start_date: null,
    end_date: null,
    active: true,
    allow_flexible_dates: null,
    description: null,
    grade_definitions: [],
    task_definitions: [],
  };
  cache.setUnit(ns, sampleUnit, waitUntil);
  cache.setTaskSheet(ns, 15, 27, { content: [{ type: "text", text: "Alice brief" }], verifiedProjects: [5183] }, waitUntil);
  await Promise.all(pending);
  assert.equal(edgeStore.size, 2);

  // Invalidate namespace: deletes tracked edge keys AND advances generation so old entries can never restore.
  pending.splice(0);
  cache.invalidateNamespace(ns, waitUntil);
  await Promise.all(pending);
  assert.equal(deletedUrls.length, 2, "invalidateNamespace must purge tracked edge cache entries");
  assert.equal(edgeStore.size, 0);
  assert.equal(await cache.getUnit(ns, 15), undefined);
  assert.equal(await cache.getTaskSheet(ns, 15, 27), undefined);

  // Even without edgeCache.delete support, bumped generation prevents old edge entries from restoring.
  const noDeleteStore = new Map<string, Response>();
  const cacheNoDelete = new WorkerReadCache({
    edgeCache: {
      async match(key: string) { return noDeleteStore.get(key)?.clone(); },
      async put(key: string, response: Response) { noDeleteStore.set(key, response.clone()); },
    },
  });
  cacheNoDelete.setUnit(ns, sampleUnit);
  cacheNoDelete.setTaskSheet(ns, 15, 27, { content: [{ type: "text", text: "Stale brief" }], verifiedProjects: [5183] });
  cacheNoDelete.invalidateNamespace(ns);
  assert.equal(await cacheNoDelete.getUnit(ns, 15), undefined, "old edge unit must not restore after generation bump");
  assert.equal(await cacheNoDelete.getTaskSheet(ns, 15, 27), undefined, "old edge sheet must not restore after generation bump");
  assert.notEqual(
    await cacheNamespace(BASE_URL, "alice", "owner-token", 0),
    await cacheNamespace(BASE_URL, "alice", "owner-token", 1),
  );
}

export async function test_worker_inflight_project_read_cannot_undo_chat_invalidation(): Promise<void> {
  const cache = new WorkerReadCache();
  const namespace = await cacheNamespace(BASE_URL, "student", "race-owner");
  let unread = 3;
  let releaseSlowRead!: () => void;
  const slowReadGate = new Promise<void>((resolve) => { releaseSlowRead = resolve; });
  let slowReadStarted!: () => void;
  const slowReadStartedGate = new Promise<void>((resolve) => { slowReadStarted = resolve; });
  let projectCallCount = 0;

  const makeService = () => new CachedWorkerService(
    { current: { baseUrl: BASE_URL, username: "student" } },
    new OnTrackClient(new HttpClient({
      baseUrl: BASE_URL,
      credentials: { username: "student", accessToken: "secret" },
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === "/api/projects") return Response.json(PROJECTS);
        if (url.pathname === "/api/projects/5183") {
          projectCallCount += 1;
          const callNum = projectCallCount;
          if (callNum === 1) {
            // First read captures stale unread=3 before chat marks comments read, and resolves AFTER chat finishes.
            const snapshotUnread = unread;
            slowReadStarted();
            await slowReadGate;
            return Response.json({ ...PROJECTS[0], tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it", num_new_comments: snapshotUnread }] });
          }
          return Response.json({ ...PROJECTS[0], tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it", num_new_comments: unread }] });
        }
        if (url.pathname === "/api/units/15") {
          return Response.json({ id: 15, code: "FIT1061", name: "AI", task_definitions: [{ id: 27, abbreviation: "1.1P", name: "Search", has_task_sheet: true }] });
        }
        if (url.pathname === "/api/projects/5183/task_def_id/27/comments") {
          unread = 0;
          return Response.json([]);
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    })),
    createClock("2026-11-19T02:00:00Z"),
    cache,
    namespace,
  );

  const client = await connect({ service: async () => makeService(), cache });

  // 1. Start slow `chats` summary read (projectCallCount=1 sees unread=3).
  const slowChatsPromise = client.callTool({ name: "chats", arguments: { unit: "5183" } });
  await slowReadStartedGate;

  // 2. While slow read is in flight, `chat` runs, marks comments read (unread -> 0), and invalidates cache.
  const chatResult = await client.callTool({ name: "chat", arguments: { unit: "5183", task: "1.1P" } });
  assert.notEqual(chatResult.isError, true);

  // 3. Slow read finishes AFTER invalidation: generation mismatch prevents repopulating stale unread=3 into cache.
  releaseSlowRead();
  await slowChatsPromise;

  // 4. Subsequent `chats` summary read must observe unread=0, not stale cached unread=3!
  const freshChats = JSON.parse(text(await client.callTool({ name: "chats", arguments: { unit: "5183" } }))) as Array<{ unread_comments: number }>;
  assert.equal(freshChats[0]?.unread_comments, 0, "in-flight project read must never undo chat invalidation");
}

export async function test_worker_cross_isolate_durable_epoch_invalidates_reads_and_edge_cache(): Promise<void> {
  // Simulate SessionBroker DO durable cacheEpoch shared across independent Worker isolates + shared edge cache.
  let durableEpoch = 0;
  const edgeStore = new Map<string, Response>();
  const sharedEdgeCache = {
    async match(key: string) { return edgeStore.get(key)?.clone(); },
    async put(key: string, response: Response) { edgeStore.set(key, response.clone()); },
  };
  const isolateACache = new WorkerReadCache({ edgeCache: sharedEdgeCache });
  const isolateBCache = new WorkerReadCache({ edgeCache: sharedEdgeCache });
  const isolateCCache = new WorkerReadCache({ edgeCache: sharedEdgeCache });

  let unread = 3;
  let taskStatus = "working_on_it";
  let sheetVersion = 1;
  let aiCalls = 0;
  let holdNextProjectRead = false;
  let releaseSlowRead: (() => void) | undefined;
  let slowReadStarted: (() => void) | undefined;

  const makeIsolateService = async (cache: WorkerReadCache) => {
    const epoch = durableEpoch;
    const namespace = await cacheNamespace(BASE_URL, "student", "cross-isolate-owner", epoch);
    return new CachedWorkerService(
      { current: { baseUrl: BASE_URL, username: "student" } },
      new OnTrackClient(new HttpClient({
        baseUrl: BASE_URL,
        credentials: { username: "student", accessToken: "secret" },
        fetch: async (input, init) => {
          const req = new Request(input, init);
          const url = new URL(req.url);
          if (url.pathname === "/api/projects") return Response.json(PROJECTS);
          if (url.pathname === "/api/projects/5183") {
            if (holdNextProjectRead) {
              holdNextProjectRead = false;
              const snapStatus = taskStatus;
              const snapUnread = unread;
              const gate = new Promise<void>((resolve) => { releaseSlowRead = resolve; });
              slowReadStarted?.();
              await gate;
              return Response.json({
                ...PROJECTS[0],
                tasks: [{ id: 21, task_definition_id: 27, status: snapStatus, num_new_comments: snapUnread }],
              });
            }
            return Response.json({
              ...PROJECTS[0],
              tasks: [{ id: 21, task_definition_id: 27, status: taskStatus, num_new_comments: unread }],
            });
          }
          if (url.pathname === "/api/units/15") {
            return Response.json({
              id: 15,
              code: "FIT1061",
              name: "AI",
              task_definitions: [{ id: 27, abbreviation: "1.1P", name: "Search", has_task_sheet: true }],
            });
          }
          if (url.pathname === "/api/units/15/task_definitions/27/task_pdf") {
            return new Response(PDF, { headers: { "Content-Type": "application/pdf", "Content-Disposition": "attachment; filename=FIT1061-1.1P.pdf" } });
          }
          if (url.pathname === "/api/projects/5183/task_def_id/27/comments") {
            unread = 0;
            return Response.json([]);
          }
          if (req.method === "PUT" && url.pathname === "/api/projects/5183/task_def_id/27") {
            taskStatus = "need_help";
            return Response.json({ id: 21, task_definition_id: 27, status: taskStatus });
          }
          return Response.json({ error: "not found" }, { status: 404 });
        },
      })),
      createClock("2026-11-19T02:00:00Z"),
      cache,
      namespace,
      undefined,
      {
        epoch,
        readEpoch: async () => durableEpoch,
        bumpEpoch: async () => { durableEpoch += 1; return durableEpoch; },
      },
    );
  };

  const ai = {
    async toMarkdown() {
      aiCalls += 1;
      return { format: "markdown", data: `# Brief v${sheetVersion}` };
    },
  };
  const clientA = await connect({ service: () => makeIsolateService(isolateACache), cache: isolateACache, ai });
  const clientB = await connect({ service: () => makeIsolateService(isolateBCache), cache: isolateBCache, ai });
  const clientC = await connect({ service: () => makeIsolateService(isolateCCache), cache: isolateCCache, ai });

  // 1. Isolate A reads unread=3 live; Isolate B executes `chat` (marking comments read: unread -> 0).
  const initialChats = JSON.parse(text(await clientA.callTool({ name: "chats", arguments: { unit: "5183" } }))) as Array<{ unread_comments: number }>;
  assert.equal(initialChats[0]?.unread_comments, 3);

  const chatRes = await clientB.callTool({ name: "chat", arguments: { unit: "5183", task: "1.1P" } });
  assert.notEqual(chatRes.isError, true);

  // 2. Isolate A's next `chats` call fetches live project detail -> sees unread=0 immediately!
  const afterChatA = JSON.parse(text(await clientA.callTool({ name: "chats", arguments: { unit: "5183" } }))) as Array<{ unread_comments: number }>;
  assert.equal(afterChatA[0]?.unread_comments, 0, "Isolate A must never serve stale unread count after Isolate B marked comments read");

  // 3. Cross-isolate in-flight read race: Isolate A starts a slow read while Isolate B mutates task state -> need_help.
  const startedGate = new Promise<void>((resolve) => { slowReadStarted = resolve; });
  holdNextProjectRead = true;
  const serviceASlow = await makeIsolateService(isolateACache);
  const slowReadPromise = serviceASlow.tasks(5183, { statuses: [] });
  await startedGate;

  const serviceBMutate = await makeIsolateService(isolateBCache);
  await serviceBMutate.taskState(5183, "1.1P", "need_help");

  releaseSlowRead?.();
  await slowReadPromise;
  const afterTaskStateA = JSON.parse(text(await clientA.callTool({ name: "tasks", arguments: { unit: "5183" } }))) as Array<{ status: string }>;
  assert.equal(afterTaskStateA[0]?.status, "need_help", "subsequent tasks read must always observe live status need_help");

  // 4. Fresh Isolate C after durable epoch bump (e.g. principal change) must NEVER hit untracked pre-invalidation edge cache entries.
  const sheetAtE0 = await clientB.callTool({ name: "task_sheet", arguments: { unit: "5183", task: "1.1P" } });
  assert.notEqual(sheetAtE0.isError, true);
  assert.equal(aiCalls, 1);
  assert.ok([...edgeStore.keys()].some((key) => key.includes("-e0/")));

  // Full invalidation in Isolate B bumps durable epoch 0 -> 1 (without deleting from sharedEdgeCache!).
  const serviceBInvalidate = await makeIsolateService(isolateBCache);
  await serviceBInvalidate.invalidateDurable("namespace");
  assert.equal(durableEpoch, 1);
  sheetVersion = 2;

  // Brand-new Isolate C arrives at epoch 1 -> edge key uses -e1 -> must NOT hit Isolate B's stale -e0 edge entry!
  const sheetAtE1 = await clientC.callTool({ name: "task_sheet", arguments: { unit: "5183", task: "1.1P" } });
  assert.notEqual(sheetAtE1.isError, true);
  assert.equal(aiCalls, 2, "fresh Isolate C at epoch 1 must not hit untracked pre-invalidation e0 edge cache");
  const bodyBlock = (sheetAtE1 as CallToolResult).content[1];
  assert.equal(bodyBlock?.type, "text");
  assert.match(bodyBlock.text, /Brief v2/u);
}

export async function test_worker_volatile_project_reads_stay_live_across_isolates_after_timeout_and_clock_advance(): Promise<void> {
  let nowMs = 1_700_000_000_000;
  const isolateACache = new WorkerReadCache({ now: () => nowMs });
  const isolateBCache = new WorkerReadCache({ now: () => nowMs });

  let unread = 3;
  let taskStatus = "working_on_it";
  let commentsMode: "hang_until_abort" | "return_502" = "hang_until_abort";
  const unitHits: string[] = [];
  const projectListHits: string[] = [];

  const makeIsolateService = async (cache: WorkerReadCache, timeoutMs?: number) => {
    const namespace = await cacheNamespace(BASE_URL, "student", "volatile-live-owner", 0);
    const http = new HttpClient({
      baseUrl: BASE_URL,
      credentials: { username: "student", accessToken: "secret" },
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (url.pathname === "/api/projects") {
          projectListHits.push(url.pathname);
          return Response.json(PROJECTS);
        }
        if (url.pathname === "/api/projects/5183") {
          return Response.json({
            ...PROJECTS[0],
            tasks: [{ id: 21, task_definition_id: 27, status: taskStatus, num_new_comments: unread }],
          });
        }
        if (url.pathname === "/api/units/15") {
          unitHits.push(url.pathname);
          return Response.json({
            id: 15,
            code: "FIT1061",
            name: "AI",
            task_definitions: [{ id: 27, abbreviation: "1.1P", name: "Search", has_task_sheet: false }],
          });
        }
        if (url.pathname === "/api/projects/5183/task_def_id/27/comments") {
          if (commentsMode === "return_502") {
            unread = 0;
            return Response.json({ error: "bad gateway" }, { status: 502 });
          }
          return new Promise<Response>((_resolve, reject) => {
            const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            if (init?.signal?.aborted) {
              onAbort();
            } else {
              init?.signal?.addEventListener("abort", onAbort, { once: true });
            }
          });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    return new CachedWorkerService(
      { current: { baseUrl: BASE_URL, username: "student" } },
      new OnTrackClient(http),
      createClock("2026-11-19T02:00:00Z"),
      cache,
      namespace,
    );
  };

  const clientB = await connect({ service: () => makeIsolateService(isolateBCache), cache: isolateBCache });

  // 1. Isolate A starts chatMarkRead which times out after 10ms while upstream holds commit.
  const svcA = await makeIsolateService(isolateACache, 10);
  await assert.rejects(
    svcA.chatMarkRead(5183, "1.1P"),
    (error) => error instanceof CliError && error.category === "network",
  );

  // 2. Advance fake clock well past 120s (180s): Isolate B reads `chats` -> sees live unread=3.
  nowMs += 180_000;
  const beforeLateCommitB = JSON.parse(text(await clientB.callTool({ name: "chats", arguments: { unit: "FIT1061" } }))) as Array<{ unread_comments: number }>;
  assert.equal(beforeLateCommitB[0]?.unread_comments, 3);

  // 3. Upstream commits unread=0 late (even >180s after timeout!): Isolate B MUST observe live 0, never stale cached 3,
  //    while still reusing Isolate B's cached /api/projects and /api/units/15!
  unread = 0;
  const unitHitsBefore = unitHits.length;
  const projectListHitsBefore = projectListHits.length;
  const afterLateCommitB = JSON.parse(text(await clientB.callTool({ name: "chats", arguments: { unit: "FIT1061" } }))) as Array<{ unread_comments: number }>;
  assert.equal(afterLateCommitB[0]?.unread_comments, 0, "Isolate B must ALWAYS see live unread=0 after late upstream commit");
  assert.equal(unitHits.length, unitHitsBefore, "static unit syllabus must remain cached across live chats reads");
  assert.equal(projectListHits.length, projectListHitsBefore, "static projects list must remain cached across live chats reads");

  // 4. Upstream 502 after side effect AND out-of-band OnTrack web UI status change both appear immediately.
  unread = 3;
  commentsMode = "return_502";
  const svcA502 = await makeIsolateService(isolateACache);
  await assert.rejects(svcA502.chatMarkRead(5183, "1.1P"));
  taskStatus = "complete";
  const liveTasksB = JSON.parse(text(await clientB.callTool({ name: "tasks", arguments: { unit: "FIT1061" } }))) as Array<{ status: string }>;
  assert.equal(liveTasksB[0]?.status, "complete", "tasks must immediately observe out-of-band OnTrack web UI status changes");
  const liveChatsAfter502 = JSON.parse(text(await clientB.callTool({ name: "chats", arguments: { unit: "FIT1061" } }))) as Array<{ unread_comments: number }>;
  assert.equal(liveChatsAfter502[0]?.unread_comments, 0, "chats must immediately observe unread=0 after 502 post-side-effect");
}
