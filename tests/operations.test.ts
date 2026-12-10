import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkIntentCommands, type Intent } from "@bunizao/cli-kit";
import { operationIntents, operationsFor, runOperation, OperationInputError } from "@bunizao/cli-kit/operations";

import { OnTrackService } from "../src/application-core.js";
import { executeCli, nounSpecs, type CliApplication } from "../src/cli-app.js";
import * as core from "../src/core.js";
import { HttpClient } from "../src/http.js";
import { OnTrackClient } from "../src/ontrack.js";
import { ontrackCatalog } from "../src/operations.js";
import * as signIn from "../src/sign-in.js";
import { createClock } from "../src/time.js";

const BASE_URL = "https://school.example.edu";
const PROJECTS = [{ id: 5183, unit: { id: 15, code: "TEST1061", name: "Testing" } }];

function service(): OnTrackService {
  const http = new HttpClient({
    baseUrl: BASE_URL,
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/projects") return Response.json(PROJECTS);
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  return new OnTrackService({ current: { baseUrl: BASE_URL, username: "student" } }, new OnTrackClient(http), createClock("2026-11-19T02:00:00Z"));
}

export async function test_core_exports_the_catalog_and_the_okta_sign_in(): Promise<void> {
  assert.equal(core.ontrackCatalog, ontrackCatalog);
  assert.equal(typeof core.signInToOnTrack, "function");
  assert.equal(typeof core.OnTrackClient, "function");
  assert.equal(ontrackCatalog.source, "ontrack");
}

export async function test_catalog_marks_what_changes_ontrack(): Promise<void> {
  const writes = ontrackCatalog.operations.filter((op) => op.mutates).map((op) => [op.name, Boolean(op.destructive)]);
  assert.deepEqual(writes, [["submit", true], ["chat", false], ["send_chat", true], ["set_task_status", false]]);
  // Downloads return bytes, so only submit needs local files: a Worker drops it and nothing else.
  const remote = operationsFor(ontrackCatalog, { filesystem: false }).map((op) => op.name);
  assert.deepEqual(ontrackCatalog.operations.map((op) => op.name).filter((name) => !remote.includes(name)), ["submit"]);
}

function submissionFetch(requests: Request[]): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    const url = new URL(request.url);
    if (url.pathname === "/api/projects") return Response.json(PROJECTS);
    if (url.pathname === "/api/projects/5183") return Response.json({ id: 5183, unit: { id: 15, code: "TEST1061", name: "Testing" }, tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it" }] });
    if (url.pathname === "/api/units/15") return Response.json({ id: 15, code: "TEST1061", name: "Testing", task_definitions: [{ id: 27, abbreviation: "P1", name: "Search", upload_requirements: [{ key: "file0", name: "Report", type: "document" }] }] });
    if (url.pathname === "/api/units/15/task_definitions/27/task_resources") return new Response(new Uint8Array([0x50, 0x4b, 3, 4]), { headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="P1-resources.zip"' } });
    if (request.method === "POST") return Response.json({ id: 21, task_definition_id: 27, status: "ready_for_feedback" }, { status: 201 });
    return Response.json({ error: "not found" }, { status: 404 });
  };
}

function submissionService(requests: Request[], withFiles: boolean): OnTrackService {
  const http = new HttpClient({ baseUrl: BASE_URL, credentials: { username: "student", accessToken: "secret" }, fetch: submissionFetch(requests) });
  return new OnTrackService({ current: { baseUrl: BASE_URL, username: "student" } }, new OnTrackClient(http), createClock("2026-11-19T02:00:00Z"), withFiles ? signIn.prepareUploads : undefined);
}

export async function test_submit_plans_on_dry_run_and_uploads_otherwise(): Promise<void> {
  const submit = ontrackCatalog.operations.find((op) => op.name === "submit")!;
  assert.equal(submit.needsLocalFilesystem, true);
  const directory = await mkdtemp(join(tmpdir(), "ontrack-catalog-submit-"));
  const report = join(directory, "report.pdf");
  try {
    await writeFile(report, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
    const requests: Request[] = [];
    const planned = await runOperation(submit, submissionService(requests, true), { unit: "5183", task: "P1", files: [report], dry_run: true }) as { action: string; uploads: unknown[] };
    assert.equal(planned.action, "planned");
    assert.deepEqual(planned.uploads, [{ requirement: "Report", type: "document", name: "report.pdf", bytes: 4 }]);
    assert.equal(requests.some((request) => request.method === "POST"), false);

    const sent = await runOperation(submit, submissionService(requests, true), { unit: "5183", task: "P1", files: [report] }) as { status: string };
    assert.equal(sent.status, "ready_for_feedback");
    assert.equal(requests.at(-1)?.method, "POST");

    // A service without an upload reader (a Worker) refuses before it reads anything.
    const none: Request[] = [];
    await assert.rejects(runOperation(submit, submissionService(none, false), { unit: "5183", task: "P1", files: [report] }), /needs local files/u);
    assert.equal(none.some((request) => request.method === "POST"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function test_task_files_returns_the_resource_bytes_with_a_name(): Promise<void> {
  const files = ontrackCatalog.operations.find((op) => op.name === "task_files")!;
  const result = await runOperation(files, submissionService([], false), { unit: "5183", task: "P1" }) as { name: string; bytes: Uint8Array; task: string };
  assert.equal(result.name, "P1-resources.zip");
  assert.equal(result.task, "P1");
  assert.equal(result.bytes.length, 4);
}

export async function test_sign_in_entry_exports_the_node_sign_in_chain(): Promise<void> {
  for (const name of ["signIn", "signOut", "openService", "loginAuthenticatedSession", "resolveAuthenticatedSession", "revokeStoredSession", "resolveConfigPaths", "prepareUploads"] as const) {
    assert.equal(typeof signIn[name], "function", name);
  }
}

export async function test_open_service_runs_the_catalog_from_environment_credentials(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-open-service-"));
  try {
    const requests: Request[] = [];
    const { service, session } = await signIn.openService({
      baseUrl: BASE_URL,
      env: { ONTRACK_CONFIG: join(directory, "config.yaml"), ONTRACK_USERNAME: "student", ONTRACK_TOKEN: "secret" },
      homeDir: directory,
      cwd: directory,
      fetch: submissionFetch(requests),
    });
    assert.equal(session.provenance, "environment");
    const units = ontrackCatalog.operations.find((op) => op.name === "units")!;
    assert.deepEqual((await runOperation(units, service, {}) as Array<{ id: number }>).map((row) => row.id), [5183]);
    assert.equal(requests[0]?.headers.get("auth-token") ?? requests[0]?.headers.get("Auth-Token"), "secret");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function test_every_operation_command_parses_against_the_command_tree(): Promise<void> {
  let program: Parameters<typeof checkIntentCommands>[0] | undefined;
  await executeCli(["--help"], { application: async () => ({}) as CliApplication, version: "0.0.0", onProgram: (built) => { program = built; } });
  assert.ok(program);
  checkIntentCommands(program, nounSpecs, operationIntents(ontrackCatalog.operations) as Intent[]);
}

export async function test_units_runs_through_the_catalog_with_validation(): Promise<void> {
  const units = ontrackCatalog.operations.find((op) => op.name === "units")!;
  const rows = await runOperation(units, service(), {}) as Array<{ id: number }>;
  assert.deepEqual(rows.map((row) => row.id), [5183]);
  await assert.rejects(runOperation(units, service(), { include_inactive: "yes" }), OperationInputError);
}
