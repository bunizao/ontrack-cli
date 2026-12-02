import assert from "node:assert/strict";

import { checkIntentCommands, type Intent } from "@bunizao/cli-kit";
import { operationIntents, operationsFor, runOperation, OperationInputError } from "@bunizao/cli-kit/operations";

import { OnTrackService } from "../src/application-core.js";
import { executeCli, nounSpecs, type CliApplication } from "../src/cli-app.js";
import * as core from "../src/core.js";
import { HttpClient } from "../src/http.js";
import { OnTrackClient } from "../src/ontrack.js";
import { ontrackCatalog } from "../src/operations.js";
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
  assert.deepEqual(writes, [["chat", false], ["send_chat", true], ["set_task_status", false]]);
  // Nothing in core touches local files; downloads and submissions stay in the CLI.
  assert.equal(operationsFor(ontrackCatalog, { filesystem: false }).length, ontrackCatalog.operations.length);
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
