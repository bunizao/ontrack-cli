import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OnTrackApplication, type SessionState } from "../src/application.js";
import type { AuthenticatedSession } from "../src/auth.js";
import { CliError } from "../src/errors.js";
import { HttpClient, type HttpRequestOptions } from "../src/http.js";
import { OnTrackClient } from "../src/ontrack.js";
import { ReadCache } from "../src/read-cache.js";
import { createClock } from "../src/time.js";
import { textPdf } from "./pdf-fixture.js";

function session(username: string): AuthenticatedSession {
  return {
    baseUrl: "https://school.example.edu",
    username,
    accessToken: "secret",
    authTokenExpiry: null,
    provenance: "environment",
    user: null,
  };
}

export async function test_user_validates_a_protected_endpoint(): Promise<void> {
  const http = {
    request: async (path: string): Promise<unknown> => {
      if (path === "api/auth/method") return { method: "saml" };
      throw new CliError("auth", "revoked", 401);
    },
  } as HttpClient;
  const app = new OnTrackApplication(
    { current: session("alice") },
    new OnTrackClient(http),
    createClock("2026-07-26T12:00:00Z"),
  );

  await assert.rejects(app.user(), (error) => error instanceof CliError && error.category === "auth");
}

export async function test_application_reads_the_current_session_after_refresh(): Promise<void> {
  const state: SessionState = { current: session("before-refresh") };
  const http = {
    request: async (path: string, options: HttpRequestOptions = {}): Promise<unknown> => {
      if (path === "api/auth/method") return { method: "saml" };
      if (path === "api/projects" && options.query?.include_inactive === true) return [];
      if (path === "api/unit_roles" && options.query?.active_only === false) return [];
      throw new Error(`unexpected request ${path}`);
    },
  } as HttpClient;
  const app = new OnTrackApplication(state, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));
  state.current = session("after-refresh");

  assert.deepEqual(await app.user(), {
    username: "after-refresh",
    base_url: "https://school.example.edu",
    auth_method: "saml",
  });
}

export async function test_application_resolves_a_unique_active_project_by_unit_code(): Promise<void> {
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(url.pathname, "/api/projects");
      assert.equal(url.search, "?include_inactive=false");
      return Response.json([
        { id: 5183, unit: { id: 15, code: "FIT1061", name: "AI" } },
        { id: 6200, unit: { id: 16, code: "FIT1045", name: "Algorithms" } },
      ]);
    },
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));

  assert.equal(await app.resolveProject("fit1045"), 6200);
}

export async function test_application_resolves_a_unit_by_name_substring_and_by_unusual_code(): Promise<void> {
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async () => Response.json([
      { id: 5183, unit: { id: 15, code: "2026-S2-AI", name: "Artificial Intelligence" } },
      { id: 6200, unit: { id: 16, code: "algo", name: "Algorithms and Data Structures" } },
      { id: 6300, unit: { id: 17, code: "Ethics", name: "Ethics in Computing" } },
    ]),
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));

  assert.equal(await app.resolveProject("2026-s2-ai"), 5183);
  assert.equal(await app.resolveProject("data structures"), 6200);
  assert.equal(await app.resolveProject("ethics"), 6300);
  await assert.rejects(
    app.resolveProject("statistics"),
    (error) => error instanceof CliError && error.category === "not_found" && error.message.includes("Your units: 2026-S2-AI, algo, Ethics"),
  );
}

export async function test_application_prefers_one_active_project_without_scanning_inactive_duplicates(): Promise<void> {
  const queries: string[] = [];
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      queries.push(url.search);
      return Response.json([{ id: 6200, unit: { id: 16, code: "FIT1045", name: "Algorithms", active: true } }]);
    },
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));

  assert.equal(await app.resolveProject("FIT1045"), 6200);
  assert.deepEqual(queries, ["?include_inactive=false"]);
}

export async function test_application_refuses_an_ambiguous_unit_code(): Promise<void> {
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async () => Response.json([
      { id: 6200, unit: { id: 16, code: "FIT1045", name: "Algorithms" } },
      { id: 6300, unit: { id: 17, code: "FIT1045", name: "Algorithms" } },
    ]),
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));

  await assert.rejects(
    app.resolveProject("FIT1045"),
    (error) => error instanceof CliError && error.category === "usage" && /6200, 6300.*project ID/iu.test(error.message),
  );
}

export async function test_application_reports_ambiguous_project_ids_once_in_numeric_order(): Promise<void> {
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async () => Response.json([
      { id: 6300, unit: { id: 17, code: "FIT1045", name: "Algorithms" } },
      { id: 6200, unit: { id: 16, code: "FIT1045", name: "Algorithms" } },
      { id: 6300, unit: { id: 17, code: "FIT1045", name: "Algorithms" } },
    ]),
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));

  await assert.rejects(
    app.resolveProject("fit1045"),
    (error) => error instanceof CliError
      && error.category === "usage"
      && error.message === "Unit fit1045 matches multiple projects: 6200, 6300. Use a project ID.",
  );
}

export async function test_application_updates_one_assigned_task_state_and_verifies_the_response(): Promise<void> {
  const requests: Request[] = [];
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      const url = new URL(request.url);
      if (url.pathname === "/api/projects/5183") return Response.json({
        id: 5183,
        unit: { id: 15, code: "FIT1061", name: "AI" },
        tasks: [{ id: 21, task_definition_id: 27, status: "not_started" }],
      });
      if (url.pathname === "/api/units/15") return Response.json({
        id: 15,
        code: "FIT1061",
        name: "AI",
        task_definitions: [{ id: 27, abbreviation: "P1", name: "Search" }],
      });
      return Response.json({ id: 21, task_definition_id: 27, status: "working_on_it" });
    },
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));

  assert.deepEqual(await app.taskState(5183, "P1", "working_on_it"), {
    project_id: 5183,
    task_definition_id: 27,
    task: "P1",
    previous_status: "not_started",
    status: "working_on_it",
  });
  assert.equal(requests.at(-1)?.method, "PUT");
}

export async function test_application_prepares_then_submits_exact_task_files(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-submit-"));
  const report = join(directory, "report.pdf");
  const requests: Request[] = [];
  try {
    await writeFile(report, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
    const http = new HttpClient({
      baseUrl: "https://school.example.edu",
      credentials: { username: "student", accessToken: "secret" },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        const url = new URL(request.url);
        if (url.pathname === "/api/projects/5183") return Response.json({
          id: 5183,
          unit: { id: 15, code: "FIT1061", name: "AI" },
          tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it" }],
        });
        if (url.pathname === "/api/units/15") return Response.json({
          id: 15,
          code: "FIT1061",
          name: "AI",
          task_definitions: [{
            id: 27,
            abbreviation: "P1",
            name: "Search",
            upload_requirements: [{ key: "file0", name: "Report", type: "document" }],
          }],
        });
        return Response.json({ id: 21, task_definition_id: 27, status: "ready_for_feedback" }, { status: 201 });
      },
    });
    const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));

    const plan = await app.prepareTaskSubmission(5183, "P1", { files: [report], type: "ready_for_feedback" });
    assert.equal(requests.some((request) => request.method === "POST"), false);
    assert.equal(plan.uploads[0]?.requirementName, "Report");
    assert.equal(plan.uploads[0]?.filename, "report.pdf");

    assert.deepEqual(await app.submitTask(plan), {
      project_id: 5183,
      task_definition_id: 27,
      task: "P1",
      previous_status: "working_on_it",
      status: "ready_for_feedback",
      submission_type: "ready_for_feedback",
      processing_async: true,
    });
    assert.equal(requests.at(-1)?.method, "POST");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function test_application_rejects_an_unsupported_student_task_state_before_writing(): Promise<void> {
  const http = { request: async () => { throw new Error("must not request"); } } as unknown as HttpClient;
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));

  await assert.rejects(
    app.taskState(5183, "P1", "complete" as never),
    (error) => error instanceof CliError && error.category === "usage" && /not_started.*working_on_it.*need_help/u.test(error.message),
  );
}

export async function test_application_rejects_an_unsupported_submission_type_before_reading_project_data(): Promise<void> {
  const http = { request: async () => { throw new Error("must not request"); } } as unknown as HttpClient;
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));

  await assert.rejects(
    app.prepareTaskSubmission(5183, "P1", { files: ["report.pdf"], type: "working_on_it" }),
    (error) => error instanceof CliError && error.category === "usage" && /ready_for_feedback.*need_help.*assess_in_portfolio/u.test(error.message),
  );
}

export async function test_application_downloads_a_task_sheet_by_abbreviation(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-task-sheet-"));
  const output = join(directory, "sheet.pdf");
  const urls: string[] = [];
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      urls.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/api/projects/5183") return Response.json({
        id: 5183,
        unit: { id: 15, code: "FIT1061", name: "AI" },
        tasks: [{ id: 21, task_definition_id: 27, status: "not_started" }],
      });
      if (url.pathname === "/api/units/15") return Response.json({
        id: 15,
        code: "FIT1061",
        name: "AI",
        task_definitions: [{ id: 27, abbreviation: "1.1", name: "Search", has_task_sheet: true }],
      });
      return new Response(new TextEncoder().encode("%PDF-1.4\n"), {
        headers: { "Content-Type": "application/pdf", "Content-Disposition": "attachment; filename=FIT1061-1.1.pdf" },
      });
    },
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));
  try {
    const receipt = await app.taskSheetDownload(5183, "1.1", { output });
    assert.deepEqual(receipt, {
      project_id: 5183,
      unit_id: 15,
      task_definition_id: 27,
      task: "1.1",
      file_path: output,
      bytes_written: 9,
      content_type: "application/pdf",
    });
    assert.equal(await readFile(output, "utf8"), "%PDF-1.4\n");
    assert.deepEqual(urls, [
      "/api/projects/5183",
      "/api/units/15",
      "/api/units/15/task_definitions/27/task_pdf?as_attachment=true",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function test_application_downloads_from_unit_definitions_when_project_tasks_are_empty(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-unit-task-sheet-"));
  const output = join(directory, "sheet.pdf");
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/projects/5183") return Response.json({
        id: 5183,
        unit: { id: 15, code: "FIT1061", name: "AI" },
        tasks: [],
      });
      if (url.pathname === "/api/units/15") return Response.json({
        id: 15,
        code: "FIT1061",
        name: "AI",
        task_definitions: [
          { id: 1, abbreviation: "X", name: "Numeric collision", has_task_sheet: true },
          { id: 27, abbreviation: "1", name: "Search", has_task_sheet: true },
        ],
      });
      assert.equal(url.pathname, "/api/units/15/task_definitions/27/task_pdf");
      return new Response(new TextEncoder().encode("%PDF-1.4\n"), {
        headers: { "Content-Type": "application/pdf", "Content-Disposition": "attachment; filename=FIT1061-P1.pdf" },
      });
    },
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));
  try {
    const receipt = await app.taskSheetDownload(5183, "1", { output });
    assert.equal((receipt as { readonly task: string }).task, "1");
    assert.equal(await readFile(output, "utf8"), "%PDF-1.4\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function test_application_reads_a_task_sheet_as_markdown_without_writing_a_file(): Promise<void> {
  const pdf = textPdf(["Hello agent", "Second line"]);
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/projects/5183") return Response.json({
        id: 5183,
        unit: { id: 15, code: "FIT1061", name: "AI" },
        tasks: [],
      });
      if (url.pathname === "/api/units/15") return Response.json({
        id: 15,
        code: "FIT1061",
        name: "AI",
        task_definitions: [{ id: 27, abbreviation: "P1", name: "Search", has_task_sheet: true }],
      });
      return new Response(Buffer.from(pdf), {
        headers: { "Content-Type": "application/pdf", "Content-Disposition": "attachment; filename=FIT1061-P1.pdf" },
      });
    },
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));
  assert.deepEqual(await app.taskRead(5183, "P1"), {
    project_id: 5183,
    unit_id: 15,
    task_definition_id: 27,
    task: "P1",
    pages: 1,
    markdown: "# FIT1061 P1 Task Sheet\n\nHello agent Second line\n",
  });
}

export async function test_application_refuses_a_missing_task_resource_before_download(): Promise<void> {
  const urls: string[] = [];
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      urls.push(url.pathname);
      if (url.pathname === "/api/projects/5183") return Response.json({
        id: 5183,
        unit: { id: 15, code: "FIT1061", name: "AI" },
        tasks: [{ id: 21, task_definition_id: 27, status: "not_started" }],
      });
      return Response.json({
        id: 15,
        code: "FIT1061",
        name: "AI",
        task_definitions: [{ id: 27, abbreviation: "1.1", name: "Search", has_task_resources: false }],
      });
    },
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));

  await assert.rejects(
    app.taskResourcesDownload(5183, "1.1", {}),
    (error) => error instanceof CliError && error.category === "upstream_api" && /no resources/i.test(error.message),
  );
  assert.deepEqual(urls, ["/api/projects/5183", "/api/units/15"]);
}

export async function test_application_rejects_upstream_placeholder_files_without_writing_output(): Promise<void> {
  for (const kind of ["sheet", "resources"] as const) {
    const directory = await mkdtemp(join(tmpdir(), `ontrack-placeholder-${kind}-`));
    const output = join(directory, kind === "sheet" ? "sheet.pdf" : "resources.zip");
    const http = new HttpClient({
      baseUrl: "https://school.example.edu",
      credentials: { username: "student", accessToken: "secret" },
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === "/api/projects/5183") return Response.json({
          id: 5183,
          unit: { id: 15, code: "FIT1061", name: "AI" },
          tasks: [{ id: 21, task_definition_id: 27, status: "not_started" }],
        });
        if (url.pathname === "/api/units/15") return Response.json({
          id: 15,
          code: "FIT1061",
          name: "AI",
          task_definitions: [{
            id: 27,
            abbreviation: "1.1",
            name: "Search",
            has_task_sheet: true,
            has_task_resources: true,
          }],
        });
        return new Response(new TextEncoder().encode("%PDF-1.4\n"), {
          headers: {
            "Content-Type": "application/pdf",
            "Content-Disposition": "attachment; filename=FileNotFound.pdf",
          },
        });
      },
    });
    const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));
    try {
      const operation = kind === "sheet"
        ? app.taskSheetDownload(5183, "1.1", { output })
        : app.taskResourcesDownload(5183, "1.1", { output });
      await assert.rejects(operation, (error) => error instanceof CliError && /no (task sheet|resources)/iu.test(error.message));
      assert.deepEqual(await readdir(directory), []);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export async function test_application_lists_chat_summaries_without_marking_messages_read(): Promise<void> {
  const urls: string[] = [];
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      urls.push(url.pathname);
      if (url.pathname === "/api/projects/5183") return Response.json({
        id: 5183,
        unit: { id: 15, code: "FIT1061", name: "AI" },
        tasks: [{ id: 21, task_definition_id: 27, status: "rediscuss", num_new_comments: 3 }],
      });
      return Response.json({
        id: 15,
        code: "FIT1061",
        name: "AI",
        task_definitions: [{ id: 27, abbreviation: "1.1", name: "Search" }],
      });
    },
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));

  assert.deepEqual(await app.chats(5183, {}), [{
    task_definition_id: 27,
    task: "1.1",
    name: "Search",
    status: "rediscuss",
    unread_comments: 3,
  }]);
  assert.deepEqual(urls, ["/api/projects/5183", "/api/units/15"]);
}

export async function test_application_fetches_one_task_chat_by_abbreviation(): Promise<void> {
  const urls: string[] = [];
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      urls.push(url.pathname);
      if (url.pathname === "/api/projects/5183") return Response.json({
        id: 5183,
        unit: { id: 15, code: "FIT1061", name: "AI" },
        tasks: [{ id: 21, task_definition_id: 27, status: "rediscuss" }],
      });
      if (url.pathname === "/api/units/15") return Response.json({
        id: 15,
        code: "FIT1061",
        name: "AI",
        task_definitions: [{ id: 27, abbreviation: "1.1", name: "Search" }],
      });
      return Response.json([]);
    },
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));

  assert.deepEqual(await app.chats(5183, { task: "1.1" }), []);
  assert.deepEqual(urls, ["/api/projects/5183", "/api/units/15", "/api/projects/5183/task_def_id/27/comments"]);
}

export async function test_application_sends_one_validated_text_comment_to_the_selected_task(): Promise<void> {
  const requests: Array<{ readonly method: string; readonly path: string; readonly body: string }> = [];
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/projects/5183") return Response.json({
        id: 5183,
        unit: { id: 15, code: "FIT1045", name: "Algorithms" },
        tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it" }],
      });
      if (url.pathname === "/api/units/15") return Response.json({
        id: 15,
        code: "FIT1045",
        name: "Algorithms",
        task_definitions: [{ id: 27, abbreviation: "P1", name: "Search" }],
      });
      requests.push({
        method: init?.method ?? "GET",
        path: url.pathname,
        body: typeof init?.body === "string" ? init.body : String(init?.body ?? ""),
      });
      return Response.json({
        id: 51,
        comment: "Please review this.",
        has_attachment: false,
        type: "text",
        is_new: false,
        reply_to_id: null,
        author: { id: 1, first_name: "Example", last_name: "Student", email: "student@example.invalid" },
        recipient: { id: 2, first_name: "Example", last_name: "Tutor", email: "tutor@example.invalid" },
        created_at: "2026-07-28T03:04:05Z",
        recipient_read_time: null,
      });
    },
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-28T04:00:00Z"));

  const plan = await app.prepareChatSend(5183, "P1", "Please review this.");
  assert.deepEqual(await app.chatSend(plan), {
    project_id: 5183,
    task_definition_id: 27,
    task: "P1",
    comment_id: 51,
    message: "Please review this.",
    created_at: "2026-07-28T03:04:05.000Z",
  });
  assert.deepEqual(requests, [{
    method: "POST",
    path: "/api/projects/5183/task_def_id/27/comments",
    body: "comment=Please+review+this.",
  }]);
}

export async function test_application_reports_upstream_chat_send_rejection_without_retrying_the_post(): Promise<void> {
  let posts = 0;
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/projects/5183") return Response.json({
        id: 5183,
        unit: { id: 15, code: "FIT1045", name: "Algorithms" },
        tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it" }],
      });
      if (url.pathname === "/api/units/15") return Response.json({
        id: 15,
        code: "FIT1045",
        name: "Algorithms",
        task_definitions: [{ id: 27, abbreviation: "P1", name: "Search" }],
      });
      posts += 1;
      return Response.json({ error: "No comment added" }, { status: 403 });
    },
    refresh: async () => {
      throw new Error("POST requests must not refresh and retry");
    },
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-28T04:00:00Z"));

  await assert.rejects(
    app.chatSend(await app.prepareChatSend(5183, "P1", "Duplicate message")),
    (error) => error instanceof CliError
      && error.category === "upstream_api"
      && error.statusCode === 403
      && /chat message.*rejected/i.test(error.message),
  );
  assert.equal(posts, 1);
}

export async function test_the_project_list_is_read_once_per_process(): Promise<void> {
  const reads: string[] = [];
  const projects = [{ id: 6200, unit: { id: 16, code: "CS101", name: "Systems", active: true } }];
  const http = {
    request: async (path: string, options: HttpRequestOptions = {}): Promise<unknown> => {
      if (path === "api/auth/method") return { method: "saml" };
      if (path === "api/projects") {
        reads.push(String(options.query?.include_inactive));
        return projects;
      }
      throw new Error(`unexpected request ${path}`);
    },
  } as HttpClient;
  const app = new OnTrackApplication(
    { current: session("alice") },
    new OnTrackClient(http),
    createClock("2026-07-26T12:00:00Z"),
  );

  // Checking the session, resolving a unit and listing units all want the same list.
  await app.user();
  assert.equal(await app.resolveProject("CS101"), 6200);
  await app.projects({ includeInactive: true });
  await app.projects({ includeInactive: false });
  assert.deepEqual(reads, ["true", "false"], "each scope is fetched at most once");
}

export async function test_reused_client_coalesces_inflight_reads_without_serving_stale_project_or_unit_forever(): Promise<void> {
  let unread = 0;
  let taskName = "Initial Search";
  let projectRequests = 0;
  let unitRequests = 0;
  const http = {
    request: async (path: string): Promise<unknown> => {
      if (path === "api/projects/5183") {
        projectRequests += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          id: 5183,
          unit: { id: 15, code: "FIT1061", name: "AI" },
          tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it", num_new_comments: unread }],
        };
      }
      if (path === "api/units/15") {
        unitRequests += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          id: 15,
          code: "FIT1061",
          name: "AI",
          task_definitions: [{ id: 27, abbreviation: "1.1P", name: taskName, has_task_sheet: true }],
        };
      }
      throw new Error(`unexpected request ${path}`);
    },
  } as HttpClient;
  const client = new OnTrackClient(http);
  const app = new OnTrackApplication({ current: session("alice") }, client, createClock("2026-07-26T12:00:00Z"));

  // Concurrent reads coalesce into one request each.
  const [p1, p2, u1, u2] = await Promise.all([
    client.getProject(5183),
    client.getProject(5183),
    client.getUnit(15),
    client.getUnit(15),
  ]);
  assert.equal(p1.id, 5183);
  assert.equal(p2.id, 5183);
  assert.equal(u1.id, 15);
  assert.equal(u2.id, 15);
  assert.equal(projectRequests, 1, "concurrent getProject calls must coalesce");
  assert.equal(unitRequests, 1, "concurrent getUnit calls must coalesce");

  // Subsequent top-level operations on the reused service see fresh upstream changes immediately.
  const firstChats = await app.chats(5183, {}) as Array<{ unread_comments: number; name: string }>;
  assert.equal(firstChats[0]?.unread_comments, 0);
  assert.equal(firstChats[0]?.name, "Initial Search");

  unread = 4;
  taskName = "Updated Search";
  const secondChats = await app.chats(5183, {}) as Array<{ unread_comments: number; name: string }>;
  assert.equal(secondChats[0]?.unread_comments, 4, "reused service must observe new tutor comments on next chats call");
  assert.equal(secondChats[0]?.name, "Updated Search", "reused service must observe updated unit definitions on next call");
}

export async function test_application_fetches_project_and_unit_in_parallel_after_resolve(): Promise<void> {
  let inFlight = 0;
  let peakInFlight = 0;
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/projects") {
        return Response.json([{ id: 5183, unit: { id: 15, code: "FIT2004", name: "Algorithms", active: true } }]);
      }
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      if (url.pathname === "/api/projects/5183") {
        return Response.json({
          id: 5183,
          unit: { id: 15, code: "FIT2004", name: "Algorithms" },
          tasks: [{ id: 1, task_definition_id: 101, status: "working_on_it" }],
        });
      }
      if (url.pathname === "/api/units/15") {
        return Response.json({
          id: 15,
          code: "FIT2004",
          name: "Algorithms",
          task_definitions: [{ id: 101, abbreviation: "1.1P", name: "Sort" }],
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));
  const id = await app.resolveProject("FIT2004");
  await app.tasks(id, { statuses: [] });
  assert.equal(peakInFlight, 2, "getProject and getUnit must run concurrently once unitId is known");
}

export async function test_application_read_cache_accelerates_repeat_task_read_and_revalidates_304(): Promise<void> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-read-cache-"));
  const pdf = textPdf(["Cached task sheet", "Second line"]);
  let clockNow = Date.parse("2026-07-26T12:00:00Z");
  let hits: string[] = [];
  const makeHttp = () => new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      hits.push(url.pathname);
      if (url.pathname === "/api/projects") {
        return Response.json([{ id: 5183, unit: { id: 15, code: "FIT1061", name: "AI", active: true } }]);
      }
      if (url.pathname === "/api/projects/5183") {
        return Response.json({
          id: 5183,
          unit: { id: 15, code: "FIT1061", name: "AI" },
          tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it" }],
        });
      }
      if (url.pathname === "/api/units/15") {
        return Response.json({
          id: 15,
          code: "FIT1061",
          name: "AI",
          task_definitions: [{ id: 27, abbreviation: "P1", name: "Search", has_task_sheet: true }],
        });
      }
      if (url.pathname === "/api/units/15/task_definitions/27/task_pdf") {
        if (request.headers.get("If-None-Match") === '"sheet-v1"') {
          return new Response(null, { status: 304, headers: { ETag: '"sheet-v1"' } });
        }
        return new Response(Buffer.from(pdf), {
          headers: {
            "Content-Type": "application/pdf",
            "Content-Disposition": "attachment; filename=FIT1061-P1.pdf",
            ETag: '"sheet-v1"',
          },
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  try {
    const cache = new ReadCache({ cacheDir, now: () => clockNow });
    const firstApp = new OnTrackApplication(
      { current: session("student") },
      new OnTrackClient(makeHttp()),
      createClock("2026-07-26T12:00:00Z"),
      undefined,
      { cache },
    );
    const id = await firstApp.resolveProject("FIT1061");
    const first = await firstApp.taskRead(id, "P1");
    assert.deepEqual(first, {
      project_id: 5183,
      unit_id: 15,
      task_definition_id: 27,
      task: "P1",
      pages: 1,
      markdown: "# FIT1061 P1 Task Sheet\n\nCached task sheet Second line\n",
    });

    // Fresh process / fresh OnTrackClient hitting the same flat-file ReadCache: 0 HTTP requests!
    hits = [];
    const secondApp = new OnTrackApplication(
      { current: session("student") },
      new OnTrackClient(makeHttp()),
      createClock("2026-07-26T12:00:00Z"),
      undefined,
      { cache },
    );
    const id2 = await secondApp.resolveProject("FIT1061");
    const second = await secondApp.taskRead(id2, "P1");
    assert.deepEqual(second, first);
    assert.deepEqual(hits, [], "warm flat-file cache must satisfy resolve + taskRead with zero HTTP requests");

    // Advance past 7d TTL: conditional ETag 304 revalidation reuses cached Markdown without re-converting PDF.
    hits = [];
    clockNow += 8 * 24 * 60 * 60 * 1_000;
    const thirdApp = new OnTrackApplication(
      { current: session("student") },
      new OnTrackClient(makeHttp()),
      createClock("2026-08-03T12:00:00Z"),
      undefined,
      { cache },
    );
    const third = await thirdApp.taskRead(5183, "P1");
    assert.deepEqual(third, first);
    assert.ok(hits.includes("/api/units/15/task_definitions/27/task_pdf"), "stale sheet should revalidate via ETag");
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_application_fails_fast_on_existing_dest_before_network(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-failfast-dest-"));
  const existing = join(directory, "existing.pdf");
  try {
    await writeFile(existing, "already here");
    let requests = 0;
    const http = {
      request: async () => {
        requests += 1;
        throw new Error("must not hit network when --dest already exists");
      },
    } as unknown as HttpClient;
    const app = new OnTrackApplication({ current: session("student") }, new OnTrackClient(http), createClock("2026-07-26T12:00:00Z"));
    await assert.rejects(
      app.taskSheetDownload(5183, "1.1", { output: existing }),
      (error) => error instanceof CliError && error.category === "usage" && /already exists/i.test(error.message),
    );
    await assert.rejects(
      app.taskResourcesDownload(5183, "1.1", { output: existing }),
      (error) => error instanceof CliError && error.category === "usage" && /already exists/i.test(error.message),
    );
    assert.equal(requests, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function test_application_read_cache_caches_project_detail_never_caches_chats_and_invalidates_on_writes(): Promise<void> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-read-cache-r2-"));
  let taskStatus = "working_on_it";
  let commentsList = [{
    id: 50,
    comment: "Initial tutor comment",
    has_attachment: false,
    type: "text",
    is_new: true,
    reply_to_id: null,
    author: { id: 2, first_name: "Tutor", last_name: "One", email: "tutor@example.invalid" },
    recipient: { id: 1, first_name: "Student", last_name: "One", email: "student@example.invalid" },
    created_at: "2026-07-28T03:04:05Z",
    recipient_read_time: null,
  }];
  let hits: string[] = [];
  const makeHttp = () => new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      hits.push(`${request.method} ${url.pathname}`);
      if (url.pathname === "/api/projects") {
        return Response.json([{ id: 5183, unit: { id: 15, code: "FIT1061", name: "AI", active: true } }]);
      }
      if (url.pathname === "/api/projects/5183") {
        return Response.json({
          id: 5183,
          unit: { id: 15, code: "FIT1061", name: "AI" },
          tasks: [{ id: 21, task_definition_id: 27, status: taskStatus, num_new_comments: 1 }],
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
      if (url.pathname === "/api/projects/5183/task_def_id/27/comments") {
        if (request.method === "POST") {
          const added = { ...commentsList[0]!, id: 51, comment: "Thanks!" };
          commentsList = [...commentsList, added];
          return Response.json(added);
        }
        return Response.json(commentsList);
      }
      if (url.pathname === "/api/projects/5183/task_def_id/27" && request.method === "PUT") {
        taskStatus = "need_help";
        return Response.json({ id: 21, task_definition_id: 27, status: taskStatus });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  const cache = new ReadCache({ cacheDir });
  const makeApp = () => new OnTrackApplication(
    { current: session("student") },
    new OnTrackClient(makeHttp()),
    createClock("2026-07-28T04:00:00Z"),
    undefined,
    { cache },
  );
  try {
    // Cold pass warms projects, project detail, and unit caches.
    const app1 = makeApp();
    const pid = await app1.resolveProject("FIT1061");
    await app1.tasks(pid, { statuses: [] });

    // Fresh process: tasks list + tasks show require ZERO HTTP requests!
    hits.splice(0);
    const app2 = makeApp();
    const pid2 = await app2.resolveProject("FIT1061");
    const tasks = await app2.tasks(pid2, { statuses: [] }) as Array<{ status: string }>;
    const shown = await app2.taskShow(pid2, "1.1P") as { status: string };
    assert.equal(tasks[0]?.status, "working_on_it");
    assert.equal(shown.status, "working_on_it");
    assert.equal(hits.length, 0, "warm tasks list and task show must use flat-file cache with zero HTTP calls");

    // First chats read fetches comments live (and invalidates project detail unread count).
    const c1 = await app2.chats(pid2, { task: "1.1P" }) as Array<{ id: number }>;
    assert.equal(c1.length, 1);
    assert.ok(hits.includes("GET /api/projects/5183/task_def_id/27/comments"), "chats read must fetch live comments");

    // Repeat chats read MUST NEVER serve cached comments (preserves mark-read side effect),
    // and must invalidate project-detail unread counts on every live read.
    const app3 = makeApp();
    await app3.tasks(5183, { statuses: [] }); // refreshes project detail after first live comment read
    hits.splice(0);
    const c2 = await app3.chats(5183, { task: "1.1P" }) as Array<{ id: number }>;
    assert.equal(c2.length, 1);
    assert.deepEqual(
      [...hits.slice(0, 2).sort(), ...hits.slice(2)],
      [
        "GET /api/projects/5183",
        "GET /api/units/15",
        "GET /api/projects/5183/task_def_id/27/comments",
      ],
      "chats read must resolve task definitions live and hit the comments endpoint live",
    );

    // Project detail was invalidated by chats read, so next tasks list refreshes it.
    hits.splice(0);
    const app3b = makeApp();
    await app3b.tasks(5183, { statuses: [] });
    assert.ok(hits.includes("GET /api/projects/5183"), "chats read must invalidate cached project detail");

    // Mutating taskState immediately invalidates project detail cache.
    const app4 = makeApp();
    await app4.taskState(5183, "1.1P", "need_help");
    hits.splice(0);
    const app5 = makeApp();
    const updatedTasks = await app5.tasks(5183, { statuses: [] }) as Array<{ status: string }>;
    assert.equal(updatedTasks[0]?.status, "need_help");
    assert.ok(hits.includes("GET /api/projects/5183"), "taskState must invalidate cached project detail");

    // Mutating chatSend immediately invalidates project detail and subsequent live chat read sees the new message.
    const plan = await app5.prepareChatSend(5183, "1.1P", "Thanks!");
    await app5.chatSend(plan);
    hits.splice(0);
    const app6 = makeApp();
    const updatedComments = await app6.chats(5183, { task: "1.1P" }) as Array<{ id: number }>;
    assert.equal(updatedComments.length, 2);
    assert.ok(hits.includes("GET /api/projects/5183"), "chatSend must invalidate cached project detail");
    assert.ok(hits.includes("GET /api/projects/5183/task_def_id/27/comments"), "chats read must fetch live comments");
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_application_fresh_flag_bypasses_reads_and_refreshes_disk_cache(): Promise<void> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-fresh-cache-"));
  let taskStatus = "working_on_it";
  let sheetText = "Initial version";
  let hits: string[] = [];
  const makeHttp = () => new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      hits.push(url.pathname);
      if (url.pathname === "/api/projects") {
        return Response.json([{ id: 5183, unit: { id: 15, code: "FIT1061", name: "AI", active: true } }]);
      }
      if (url.pathname === "/api/projects/5183") {
        return Response.json({
          id: 5183,
          unit: { id: 15, code: "FIT1061", name: "AI" },
          tasks: [{ id: 21, task_definition_id: 27, status: taskStatus }],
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
        return new Response(Buffer.from(textPdf([sheetText])), {
          headers: {
            "Content-Type": "application/pdf",
            "Content-Disposition": "attachment; filename=FIT1061-1.1P.pdf",
          },
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  const cache = new ReadCache({ cacheDir });
  const makeApp = (fresh = false) => new OnTrackApplication(
    { current: session("student") },
    new OnTrackClient(makeHttp()),
    createClock("2026-07-28T04:00:00Z"),
    undefined,
    { cache, fresh },
  );
  try {
    // 1. Warm the disk cache with initial state.
    const app1 = makeApp();
    const pid = await app1.resolveProject("FIT1061");
    assert.equal(((await app1.tasks(pid, { statuses: [] })) as Array<{ status: string }>)[0]?.status, "working_on_it");
    assert.match(((await app1.taskRead(pid, "1.1P")) as { markdown: string }).markdown, /Initial version/u);

    // 2. Upstream changes while disk cache is still warm.
    taskStatus = "ready_for_feedback";
    sheetText = "Refreshed version";

    // 3. --fresh bypasses cache reads AND writes the new upstream state back to disk cache.
    hits.splice(0);
    const freshApp = makeApp(true);
    const freshPid = await freshApp.resolveProject("FIT1061");
    const freshTasks = await freshApp.tasks(freshPid, { statuses: [] }) as Array<{ status: string }>;
    const freshSheet = await freshApp.taskRead(freshPid, "1.1P") as { markdown: string };
    assert.equal(freshTasks[0]?.status, "ready_for_feedback");
    assert.match(freshSheet.markdown, /Refreshed version/u);
    assert.ok(hits.includes("/api/projects/5183"), "--fresh must fetch project detail live");
    assert.ok(hits.includes("/api/units/15/task_definitions/27/task_pdf"), "--fresh must fetch task sheet live");

    // 4. Subsequent normal invocation reads the refreshed disk cache with zero HTTP calls.
    hits.splice(0);
    const warmApp = makeApp(false);
    const warmPid = await warmApp.resolveProject("FIT1061");
    const warmTasks = await warmApp.tasks(warmPid, { statuses: [] }) as Array<{ status: string }>;
    const warmSheet = await warmApp.taskRead(warmPid, "1.1P") as { markdown: string };
    assert.equal(warmTasks[0]?.status, "ready_for_feedback");
    assert.match(warmSheet.markdown, /Refreshed version/u);
    assert.deepEqual(hits, [], "cache refreshed by --fresh must satisfy follow-up reads with zero HTTP calls");
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_application_read_cache_isolates_units_and_sheets_across_users(): Promise<void> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-user-isolation-"));
  let hits: string[] = [];
  const makeHttp = (username: string, role: string, sheetLine: string) => new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username, accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      hits.push(`${username}:${url.pathname}`);
      if (url.pathname === "/api/projects") {
        return Response.json([{ id: 5183, unit: { id: 15, code: "FIT1061", name: "AI", my_role: role, active: true } }]);
      }
      if (url.pathname === "/api/projects/5183") {
        return Response.json({
          id: 5183,
          unit: { id: 15, code: "FIT1061", name: "AI", my_role: role },
          tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it" }],
        });
      }
      if (url.pathname === "/api/units/15") {
        return Response.json({
          id: 15,
          code: "FIT1061",
          name: "AI",
          my_role: role,
          task_definitions: [{ id: 27, abbreviation: "1.1P", name: "Search", has_task_sheet: true }],
        });
      }
      if (url.pathname === "/api/units/15/task_definitions/27/task_pdf") {
        return new Response(Buffer.from(textPdf([sheetLine])), {
          headers: {
            "Content-Type": "application/pdf",
            "Content-Disposition": "attachment; filename=FIT1061-1.1P.pdf",
          },
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  const cache = new ReadCache({ cacheDir });
  try {
    // Alice (Tutor) warms unit + sheet caches.
    const alice = new OnTrackApplication(
      { current: session("alice") },
      new OnTrackClient(makeHttp("alice", "Tutor", "Alice brief")),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache },
    );
    const aliceProject = await alice.project(5183) as { unit: { summary: { my_role: string } } };
    const aliceSheet = await alice.taskRead(5183, "1.1P") as { markdown: string };
    assert.equal(aliceProject.unit.summary.my_role, "Tutor");
    assert.match(aliceSheet.markdown, /Alice brief/u);

    // Bob (Student) shares the same cache dir & unitId 15, but MUST NOT inherit Alice's unit or sheet cache.
    hits.splice(0);
    const bob = new OnTrackApplication(
      { current: session("bob") },
      new OnTrackClient(makeHttp("bob", "Student", "Bob brief")),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache },
    );
    const bobProject = await bob.project(5183) as { unit: { summary: { my_role: string } } };
    const bobSheet = await bob.taskRead(5183, "1.1P") as { markdown: string };
    assert.equal(bobProject.unit.summary.my_role, "Student");
    assert.match(bobSheet.markdown, /Bob brief/u);
    assert.ok(hits.includes("bob:/api/units/15"), "unit cache must be isolated per username");
    assert.ok(hits.includes("bob:/api/units/15/task_definitions/27/task_pdf"), "sheet cache must be isolated per username");

    // clearAll (used on logout) clears all buckets including units and sheets.
    await cache.clearAll();
    hits.splice(0);
    const aliceAgain = new OnTrackApplication(
      { current: session("alice") },
      new OnTrackClient(makeHttp("alice", "Tutor", "Alice brief")),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache },
    );
    await aliceAgain.taskRead(5183, "1.1P");
    assert.ok(hits.includes("alice:/api/units/15"), "clearAll must remove cached units");
    assert.ok(hits.includes("alice:/api/units/15/task_definitions/27/task_pdf"), "clearAll must remove cached sheets");
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_unit_resolution_refreshes_active_projects_before_archived_fallback_and_supports_live(): Promise<void> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-resolve-semester-"));
  const cache = new ReadCache({ cacheDir });
  let liveActive = [
    { id: 100, unit: { id: 10, code: "FIT1008", name: "CS", active: true } },
    { id: 202, unit: { id: 22, code: "FIT2004", name: "Algorithms", active: true } },
  ];
  let hits: string[] = [];
  const makeHttp = () => new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      hits.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/api/projects") {
        const includeInactive = url.searchParams.get("include_inactive") === "true";
        if (!includeInactive) return Response.json(liveActive);
        return Response.json([
          ...liveActive,
          { id: 101, unit: { id: 11, code: "FIT2004", name: "Algorithms (Archived)", active: false } },
        ]);
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  try {
    // Seed disk cache with stale active list (missing newly enrolled FIT2004) + cached inactive list containing archived FIT2004.
    await cache.setProjects("https://school.example.edu", "student", false, [
      { id: 100, unit: { id: 10, code: "FIT1008", name: "CS", active: true }, target_grade: null, portfolio_available: null, user_id: null, unit_id: 10 },
    ]);
    await cache.setProjects("https://school.example.edu", "student", true, [
      { id: 100, unit: { id: 10, code: "FIT1008", name: "CS", active: true }, target_grade: null, portfolio_available: null, user_id: null, unit_id: 10 },
      { id: 101, unit: { id: 11, code: "FIT2004", name: "Algorithms (Archived)", active: false }, target_grade: null, portfolio_available: null, user_id: null, unit_id: 11 },
    ]);

    const app = new OnTrackApplication(
      { current: session("student") },
      new OnTrackClient(makeHttp()),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache },
    );
    const resolved = await app.resolveProject("FIT2004");
    assert.equal(resolved, 202, "cached active miss must refresh active list live before falling back to archived project 101");

    // Now seed cache with old active semester 202 while upstream moved to semester 303.
    liveActive = [
      { id: 100, unit: { id: 10, code: "FIT1008", name: "CS", active: true } },
      { id: 303, unit: { id: 33, code: "FIT2004", name: "Algorithms S2", active: true } },
    ];
    hits.splice(0);
    const liveApp = new OnTrackApplication(
      { current: session("student") },
      new OnTrackClient(makeHttp()),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache },
    );
    const liveResolved = await liveApp.resolveProject("FIT2004", { live: true });
    assert.equal(liveResolved, 303, "live resolution for mutating commands must bypass stale active cache");
    assert.ok(hits.includes("/api/projects?include_inactive=false"));
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_application_never_writes_cache_under_previous_username_after_principal_change(): Promise<void> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-principal-change-"));
  const cache = new ReadCache({ cacheDir });
  const state = { current: session("alice") };
  let firstRequest = true;
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "alice", accessToken: "old-token" },
    refresh: async () => {
      state.current = session("bob");
      return { username: "bob", accessToken: "bob-token" };
    },
    fetch: async (input) => {
      const request = new Request(input);
      const url = new URL(request.url);
      if (firstRequest) {
        firstRequest = false;
        return Response.json({ error: "expired" }, { status: 401 });
      }
      if (url.pathname === "/api/projects/5183") {
        return Response.json({
          id: 5183,
          unit: { id: 15, code: "FIT1061", name: "Bob Private Unit" },
          tasks: [{ id: 21, task_definition_id: 27, status: "complete" }],
        });
      }
      if (url.pathname === "/api/units/15") {
        return Response.json({
          id: 15,
          code: "FIT1061",
          name: "Bob Private Unit",
          task_definitions: [{ id: 27, abbreviation: "1.1P", name: "Search", has_task_sheet: true }],
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  try {
    const app = new OnTrackApplication(state, new OnTrackClient(http), createClock("2026-07-28T04:00:00Z"), undefined, { cache });
    await app.project(5183);
    assert.equal(await cache.getProject("https://school.example.edu", "alice", 5183), undefined, "Bob's project must never be cached under Alice");
    assert.equal(await cache.getUnit("https://school.example.edu", "alice", 15), undefined, "Bob's unit must never be cached under Alice");
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_mutating_operations_bypass_cached_project_and_unit_task_definitions(): Promise<void> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-mutate-live-def-"));
  const cache = new ReadCache({ cacheDir });
  const uploadFile = join(cacheDir, "report.pdf");
  await writeFile(uploadFile, "%PDF-1.4\nbody");
  let activeDefId = 27;
  const targetedDefs: string[] = [];
  const makeHttp = () => new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/api/projects/5183") {
        return Response.json({
          id: 5183,
          unit: { id: 15, code: "FIT1061", name: "AI" },
          tasks: [{ id: 21, task_definition_id: activeDefId, status: "working_on_it" }],
        });
      }
      if (url.pathname === "/api/units/15") {
        return Response.json({
          id: 15,
          code: "FIT1061",
          name: "AI",
          task_definitions: [{
            id: activeDefId,
            abbreviation: "1.1P",
            name: "Search",
            has_task_sheet: true,
            upload_requirements: [{ key: "file0", name: "Report", type: "document" }],
          }],
        });
      }
      if (url.pathname.startsWith("/api/projects/5183/task_def_id/")) {
        targetedDefs.push(`${request.method} ${url.pathname}`);
        if (request.method === "PUT") {
          return Response.json({ id: 21, task_definition_id: activeDefId, status: "need_help" });
        }
        return Response.json([]);
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  const makeApp = () => new OnTrackApplication(
    { current: session("student") },
    new OnTrackClient(makeHttp()),
    createClock("2026-07-28T04:00:00Z"),
    undefined,
    { cache },
  );
  try {
    // 1. Warm the disk cache with 1.1P -> task_definition_id 27.
    await makeApp().tasks(5183, { statuses: [] });

    // 2. Upstream re-assigns 1.1P -> task_definition_id 28 while disk cache still has 27.
    activeDefId = 28;

    await makeApp().taskState(5183, "1.1P", "need_help");
    const chatPlan = await makeApp().prepareChatSend(5183, "1.1P", "Hello");
    assert.equal(chatPlan.taskDefinitionId, 28, "prepareChatSend must resolve live task definition");
    await makeApp().chats(5183, { task: "1.1P" });
    await makeApp().chatMarkRead(5183, "1.1P");
    const submitPlan = await makeApp().prepareTaskSubmission(5183, "1.1P", { files: [uploadFile], type: "ready_for_feedback" });
    assert.equal(submitPlan.taskDefinitionId, 28, "prepareTaskSubmission must resolve live task definition");

    assert.deepEqual(targetedDefs, [
      "PUT /api/projects/5183/task_def_id/28",
      "GET /api/projects/5183/task_def_id/28/comments",
      "GET /api/projects/5183/task_def_id/28/comments",
    ], "mutating commands must never target stale cached task_definition_id 27");
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_delayed_cli_read_cannot_repopulate_invalidated_shared_or_disk_cache(): Promise<void> {
  // 1. Plain shared mock cache (without readEpoch): delayed read in A must not overwrite B's chatMarkRead invalidation.
  let unread = 3;
  let holdRead = true;
  let readStarted!: () => void;
  let releaseRead!: () => void;
  const startedGate = new Promise<void>((resolve) => { readStarted = resolve; });
  const releaseGate = new Promise<void>((resolve) => { releaseRead = resolve; });

  const mockStore = new Map<string, unknown>();
  const sharedMockCache = {
    async getProjects(_baseUrl: string, _username: string, includeInactive: boolean) {
      return mockStore.get(`projects:${includeInactive}`) as undefined;
    },
    async setProjects(_baseUrl: string, _username: string, includeInactive: boolean, value: unknown) {
      mockStore.set(`projects:${includeInactive}`, value);
    },
    async getProject(_baseUrl: string, _username: string, projectId: number) {
      return mockStore.get(`project:${projectId}`) as undefined;
    },
    async setProject(_baseUrl: string, _username: string, projectId: number, value: unknown) {
      mockStore.set(`project:${projectId}`, value);
    },
    async invalidateProject(_baseUrl: string, _username: string, projectId: number) {
      mockStore.delete(`project:${projectId}`);
    },
    async getUnit(_baseUrl: string, _username: string, unitId: number) {
      return mockStore.get(`unit:${unitId}`) as undefined;
    },
    async setUnit(_baseUrl: string, _username: string, unit: { id: number }) {
      mockStore.set(`unit:${unit.id}`, unit);
    },
  } as unknown as ReadCache;

  const makeHttp = (gate?: { onStart: () => void; wait: Promise<void> }) => new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/projects/5183") {
        if (holdRead && gate) {
          holdRead = false;
          const snapUnread = unread;
          gate.onStart();
          await gate.wait;
          return Response.json({
            id: 5183,
            unit: { id: 15, code: "FIT1061", name: "AI" },
            tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it", num_new_comments: snapUnread }],
          });
        }
        return Response.json({
          id: 5183,
          unit: { id: 15, code: "FIT1061", name: "AI" },
          tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it", num_new_comments: unread }],
        });
      }
      if (url.pathname === "/api/units/15") {
        return Response.json({
          id: 15,
          code: "FIT1061",
          name: "AI",
          task_definitions: [{ id: 27, abbreviation: "1.1P", name: "Search", has_task_sheet: false }],
        });
      }
      if (url.pathname === "/api/projects/5183/task_def_id/27/comments") {
        unread = 0;
        return Response.json([]);
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });

  const appA = new OnTrackApplication(
    { current: session("student") },
    new OnTrackClient(makeHttp({ onStart: readStarted, wait: releaseGate })),
    createClock("2026-07-28T04:00:00Z"),
    undefined,
    { cache: sharedMockCache },
  );
  const appB = new OnTrackApplication(
    { current: session("student") },
    new OnTrackClient(makeHttp()),
    createClock("2026-07-28T04:00:00Z"),
    undefined,
    { cache: sharedMockCache },
  );

  const slowReadA = appA.chats(5183, {});
  await startedGate;
  await appB.chatMarkRead(5183, "1.1P");
  releaseRead();
  await slowReadA;

  assert.equal(mockStore.has("project:5183"), false, "delayed read must not repopulate invalidated shared mock cache");
  const appC = new OnTrackApplication(
    { current: session("student") },
    new OnTrackClient(makeHttp()),
    createClock("2026-07-28T04:00:00Z"),
    undefined,
    { cache: sharedMockCache },
  );
  const freshMockChats = await appC.chats(5183, {}) as Array<{ unread_comments: number }>;
  assert.equal(freshMockChats[0]?.unread_comments, 0, "next CLI read must see live unread=0");

  // 2. Two independent disk ReadCache instances sharing one cacheDir (simulating separate OS CLI processes).
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-cross-proc-epoch-"));
  try {
    unread = 3;
    holdRead = true;
    let diskStarted!: () => void;
    let diskRelease!: () => void;
    const diskStartedGate = new Promise<void>((resolve) => { diskStarted = resolve; });
    const diskReleaseGate = new Promise<void>((resolve) => { diskRelease = resolve; });

    const procACache = new ReadCache({ cacheDir });
    const procBCache = new ReadCache({ cacheDir });
    const procCCache = new ReadCache({ cacheDir });

    const procA = new OnTrackApplication(
      { current: session("student") },
      new OnTrackClient(makeHttp({ onStart: diskStarted, wait: diskReleaseGate })),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache: procACache },
    );
    const procB = new OnTrackApplication(
      { current: session("student") },
      new OnTrackClient(makeHttp()),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache: procBCache },
    );

    const slowDiskRead = procA.chats(5183, {});
    await diskStartedGate;
    await procB.chatMarkRead(5183, "1.1P");
    diskRelease();
    await slowDiskRead;

    assert.equal(
      await procCCache.getProject("https://school.example.edu", "student", 5183),
      undefined,
      "delayed read in Process A must not repopulate disk cache invalidated by Process B",
    );
    const procC = new OnTrackApplication(
      { current: session("student") },
      new OnTrackClient(makeHttp()),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache: procCCache },
    );
    const freshDiskChats = await procC.chats(5183, {}) as Array<{ unread_comments: number }>;
    assert.equal(freshDiskChats[0]?.unread_comments, 0, "Process C must see live unread=0, never stale cached 3");
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_disk_cache_rejects_stale_renamed_entry_before_post_write_cleanup_via_envelope_epoch(): Promise<void> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-envelope-epoch-"));
  const baseUrl = "https://school.example.edu";
  const username = "student";
  try {
    const cacheA = new ReadCache({ cacheDir });
    const cacheB = new ReadCache({ cacheDir });
    const cacheC = new ReadCache({ cacheDir });

    const epoch1 = await cacheA.readOrInitEpoch(baseUrl, username, 5183);
    assert.ok(epoch1, "readOrInitEpoch must initialize unique UUID epoch files on empty cache dir");
    let postWriteCheckEntered!: () => void;
    let releasePostWriteCheck!: () => void;
    const postWriteReached = new Promise<void>((resolve) => { postWriteCheckEntered = resolve; });
    const postWriteGate = new Promise<void>((resolve) => { releasePostWriteCheck = resolve; });

    const originalReadEpoch = cacheA.readEpoch.bind(cacheA);
    let readEpochCalls = 0;
    cacheA.readEpoch = async (url, user, projectId) => {
      readEpochCalls += 1;
      if (readEpochCalls === 1) {
        // Pre-write check observes epoch1, then Process B invalidates (bumping disk epoch to epoch2)
        // right before setProject performs its atomic rename.
        const snapshot = await originalReadEpoch(url, user, projectId);
        await cacheB.invalidateProject(baseUrl, username, 5183);
        return snapshot;
      }
      // Pause right after the stale atomic rename lands on disk, before post-write cleanup runs.
      postWriteCheckEntered();
      await postWriteGate;
      return originalReadEpoch(url, user, projectId);
    };

    const unitSummary = {
      id: 15,
      code: "FIT1061",
      name: "AI",
      my_role: "Student",
      start_date: null,
      end_date: null,
      active: true,
      allow_flexible_dates: null,
    };
    const staleSetPromise = cacheA.setProject(
      baseUrl,
      username,
      5183,
      {
        id: 5183,
        unit: unitSummary,
        target_grade: null,
        submitted_grade: null,
        compile_portfolio: null,
        portfolio_available: null,
        uses_draft_learning_summary: null,
        flexible_dates: false,
        special_consideration_days: 0,
        tasks: [{
          id: 21,
          task_definition_id: 27,
          status: "working_on_it",
          due_date: null,
          target_due_date: null,
          target_start_date: null,
          submission_date: null,
          completion_date: null,
          moved_to_discuss_at: null,
          discuss_timeout_expiry_at: null,
          extensions: 0,
          times_assessed: 0,
          grade: null,
          quality_pts: null,
          include_in_portfolio: null,
          num_new_comments: 3,
        }],
      },
      { expectedEpoch: epoch1 },
    );

    await postWriteReached;
    const filesOnDisk = await readdir(join(cacheDir, "projects-detail"));
    assert.equal(filesOnDisk.length, 1, "stale renamed project file must physically exist on disk before post-write cleanup");

    // Third reader MUST reject the stale renamed file via embedded envelope epoch !== currentEpoch.
    assert.equal(
      await cacheC.getProject(baseUrl, username, 5183),
      undefined,
      "getProject must reject stale renamed entry whose embedded epoch does not match current disk epoch",
    );

    releasePostWriteCheck();
    await staleSetPromise;
    assert.equal(
      (await readdir(join(cacheDir, "projects-detail"))).length,
      0,
      "post-write check must also clean up the stale renamed file",
    );

    // Also verify getProjects and getUnit reject stale-epoch envelopes after clearProjects bumps account epoch.
    const accountEpoch1 = await cacheC.readOrInitEpoch(baseUrl, username);
    assert.ok(accountEpoch1);
    await cacheC.setProjects(baseUrl, username, false, [{
      id: 5183,
      unit: unitSummary,
      target_grade: null,
      portfolio_available: null,
      user_id: null,
      unit_id: 15,
    }], {
      expectedEpoch: accountEpoch1,
    });
    await cacheC.setUnit(baseUrl, username, {
      ...unitSummary,
      description: null,
      grade_definitions: [],
      task_definitions: [],
    }, {
      expectedEpoch: accountEpoch1,
    });
    assert.equal((await cacheC.getProjects(baseUrl, username, false))?.length, 1);
    assert.equal((await cacheC.getUnit(baseUrl, username, 15))?.id, 15);

    await cacheB.clearProjects(baseUrl, username);
    assert.equal(await cacheC.getProjects(baseUrl, username, false), undefined, "getProjects must miss after account epoch bump");
    assert.equal(await cacheC.getUnit(baseUrl, username, 15), undefined, "getUnit must miss after account epoch bump");
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_disk_cache_logout_clear_all_never_restores_prior_epoch_for_delayed_reads(): Promise<void> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-logout-epoch-"));
  const baseUrl = "https://school.example.edu";
  const username = "student";
  try {
    const cacheA = new ReadCache({ cacheDir });
    const cacheB = new ReadCache({ cacheDir });
    const cacheC = new ReadCache({ cacheDir });

    // Missing epoch files on a brand-new cache dir must return undefined, NEVER a matchable sentinel like "|".
    assert.equal(await cacheA.readEpoch(baseUrl, username), undefined);
    assert.equal(await cacheA.readEpoch(baseUrl, username, 5183), undefined);

    let unread = 3;
    let holdRead = true;
    let readStarted!: () => void;
    let releaseRead!: () => void;
    const startedGate = new Promise<void>((resolve) => { readStarted = resolve; });
    const releaseGate = new Promise<void>((resolve) => { releaseRead = resolve; });

    const makeHttp = (pauseFirst: boolean) => new HttpClient({
      baseUrl,
      credentials: { username, accessToken: "secret" },
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === "/api/projects/5183") {
          if (pauseFirst && holdRead) {
            holdRead = false;
            const snapUnread = unread;
            readStarted();
            await releaseGate;
            return Response.json({
              id: 5183,
              unit: { id: 15, code: "FIT1061", name: "AI" },
              tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it", num_new_comments: snapUnread }],
            });
          }
          return Response.json({
            id: 5183,
            unit: { id: 15, code: "FIT1061", name: "AI" },
            tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it", num_new_comments: unread }],
          });
        }
        if (url.pathname === "/api/units/15") {
          return Response.json({
            id: 15,
            code: "FIT1061",
            name: "AI",
            task_definitions: [{ id: 27, abbreviation: "1.1P", name: "Search", has_task_sheet: false }],
          });
        }
        if (url.pathname === "/api/projects/5183/task_def_id/27/comments") {
          unread = 0;
          return Response.json([]);
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const appA = new OnTrackApplication(
      { current: session(username) },
      new OnTrackClient(makeHttp(true)),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache: cacheA },
    );
    const appB = new OnTrackApplication(
      { current: session(username) },
      new OnTrackClient(makeHttp(false)),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache: cacheB },
    );

    // 1. Start read A on fresh empty cache dir -> O_EXCL creates unique initial UUID epoch.
    const slowReadA = appA.chats(5183, {});
    await startedGate;
    const preLogoutEpoch = await cacheA.readEpoch(baseUrl, username, 5183);
    assert.ok(preLogoutEpoch && preLogoutEpoch.includes("|"));

    // 2. Process B invalidates project (marks comments read: unread -> 0) and then runs logout (clearAll deletes epochs).
    await appB.chatMarkRead(5183, "1.1P");
    await cacheB.clearAll();
    assert.equal(await cacheC.readEpoch(baseUrl, username, 5183), undefined, "clearAll must leave readEpoch undefined");

    // 3. Release delayed read A: it must NOT repopulate cache under pre-logout epoch!
    releaseRead();
    await slowReadA;
    assert.equal(
      await cacheC.getProject(baseUrl, username, 5183),
      undefined,
      "delayed read after invalidateProject + logout clearAll must NEVER be served by getProject",
    );

    // 4. Even if a stale pre-logout epoch is re-initialized after logout, the new UUID never matches preLogoutEpoch.
    const postLogoutEpoch = await cacheC.readOrInitEpoch(baseUrl, username, 5183);
    assert.ok(postLogoutEpoch);
    assert.notEqual(postLogoutEpoch, preLogoutEpoch, "re-initialized post-logout UUID epoch must never equal pre-logout epoch");

    const appC = new OnTrackApplication(
      { current: session(username) },
      new OnTrackClient(makeHttp(false)),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache: cacheC },
    );
    const freshChats = await appC.chats(5183, {}) as Array<{ unread_comments: number }>;
    assert.equal(freshChats[0]?.unread_comments, 0, "post-logout read must observe live unread=0");
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_disk_sheet_cache_logout_clear_all_blocks_delayed_write_and_stale_reads(): Promise<void> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-sheet-logout-epoch-"));
  const baseUrl = "https://school.example.edu";
  const username = "student";
  const pdfBytes = textPdf(["Confidential task sheet"]);
  try {
    const cacheA = new ReadCache({ cacheDir });
    const cacheB = new ReadCache({ cacheDir });
    const cacheC = new ReadCache({ cacheDir });

    let pdfStarted!: () => void;
    let releasePdf!: () => void;
    const pdfStartedGate = new Promise<void>((resolve) => { pdfStarted = resolve; });
    const pdfReleaseGate = new Promise<void>((resolve) => { releasePdf = resolve; });

    const httpA = new HttpClient({
      baseUrl,
      credentials: { username, accessToken: "secret" },
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === "/api/projects/5183") {
          return Response.json({
            id: 5183,
            unit: { id: 15, code: "FIT1061", name: "AI" },
            tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it" }],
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
          pdfStarted();
          await pdfReleaseGate;
          return new Response(Buffer.from(pdfBytes), {
            headers: {
              "Content-Type": "application/pdf",
              "Content-Disposition": "attachment; filename=FIT1061-1.1P.pdf",
              ETag: "\"sheet-v1\"",
            },
          });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const appA = new OnTrackApplication(
      { current: session(username) },
      new OnTrackClient(httpA),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache: cacheA },
    );

    // 1. Pause `tasks read` during PDF download, run logout (`clearAll()`) in Process B, then release download.
    const readPromise = appA.taskRead(5183, "1.1P");
    await pdfStartedGate;
    await cacheB.clearAll();
    assert.equal(await cacheC.readEpoch(baseUrl, username), undefined, "clearAll must delete account epoch file");

    releasePdf();
    await readPromise;

    // Delayed setSheet must NOT recreate the deleted cache entry, and getSheet must return undefined.
    assert.equal(
      await cacheC.getSheet(baseUrl, username, 15, 27),
      undefined,
      "delayed taskRead download after logout clearAll must not repopulate sheet cache",
    );
    const remainingSheets = await readdir(join(cacheDir, "sheets")).catch(() => []);
    assert.equal(remainingSheets.length, 0, "sheets directory must remain empty after delayed write post-logout");

    // 2. Even if a stale sheet entry lands on disk before post-write cleanup, getSheet rejects it while epoch is missing or rotated.
    const epoch1 = await cacheA.readOrInitEpoch(baseUrl, username);
    assert.ok(epoch1);
    let postWriteReached!: () => void;
    let releasePostWrite!: () => void;
    const postWriteReachedGate = new Promise<void>((resolve) => { postWriteReached = resolve; });
    const postWriteGate = new Promise<void>((resolve) => { releasePostWrite = resolve; });
    const originalReadEpoch = cacheA.readEpoch.bind(cacheA);
    let calls = 0;
    cacheA.readEpoch = async (url, user, projectId) => {
      calls += 1;
      if (calls === 1) {
        const snap = await originalReadEpoch(url, user, projectId);
        await cacheB.clearAll();
        return snap;
      }
      postWriteReached();
      await postWriteGate;
      return originalReadEpoch(url, user, projectId);
    };

    const staleSet = cacheA.setSheet(
      baseUrl,
      username,
      15,
      27,
      { pages: 1, markdown: "# Stale sheet\n", verifiedProjects: [5183] },
      { expectedEpoch: epoch1 },
    );
    await postWriteReachedGate;
    assert.equal((await readdir(join(cacheDir, "sheets"))).length, 1, "stale sheet file exists before post-write cleanup");
    assert.equal(
      await cacheC.getSheet(baseUrl, username, 15, 27),
      undefined,
      "getSheet must reject stale sheet while account epoch is missing",
    );
    // Re-initializing a fresh post-logout epoch also rejects the stale sheet because the new UUID differs.
    const epoch2 = await cacheC.readOrInitEpoch(baseUrl, username);
    assert.ok(epoch2 && epoch2 !== epoch1);
    assert.equal(
      await cacheC.getSheet(baseUrl, username, 15, 27),
      undefined,
      "getSheet must reject stale sheet after account epoch rotates to a new UUID",
    );
    releasePostWrite();
    await staleSet;
    assert.equal((await readdir(join(cacheDir, "sheets"))).length, 0, "post-write check must remove stale sheet file");
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_application_task_read_supports_outline_section_and_pages_from_warm_cache(): Promise<void> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-slice-cache-"));
  const hits: string[] = [];
  const pdf = textPdf(["## Overview", "Read the spec carefully", "## Grading", "Pass criteria"]);
  const makeHttp = () => new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "secret" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      hits.push(url.pathname);
      if (url.pathname === "/api/projects") {
        return Response.json([{ id: 5183, unit: { id: 15, code: "FIT1061", name: "AI", active: true } }]);
      }
      if (url.pathname === "/api/projects/5183") {
        return Response.json({
          id: 5183,
          unit: { id: 15, code: "FIT1061", name: "AI" },
          tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it" }],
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
        return new Response(Buffer.from(pdf), {
          headers: { "Content-Type": "application/pdf", "Content-Disposition": "attachment; filename=FIT1061-1.1P.pdf" },
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  const cache = new ReadCache({ cacheDir });
  const makeApp = () => new OnTrackApplication(
    { current: session("student") },
    new OnTrackClient(makeHttp()),
    createClock("2026-07-28T04:00:00Z"),
    undefined,
    { cache },
  );
  try {
    // Cold pass warms disk cache (including pageRanges metadata).
    const cold = makeApp();
    const pid = await cold.resolveProject("FIT1061");
    await cold.taskRead(pid, "1.1P");

    // Warm follow-up reads with --outline and --pages hit disk cache with ZERO HTTP calls.
    hits.splice(0);
    const warm = makeApp();
    const pid2 = await warm.resolveProject("FIT1061");
    const outline = await warm.taskRead(pid2, "1.1P", { outline: true }) as { markdown: string };
    const page1 = await warm.taskRead(pid2, "1.1P", { pages: "1" }) as { markdown: string };
    assert.equal(hits.length, 0, "warm sliced taskRead must require zero HTTP calls");
    assert.match(outline.markdown, /FIT1061 1\.1P Task Sheet — Outline \(1 page/u);
    assert.match(page1.markdown, /# FIT1061 1\.1P Task Sheet \(page 1 of 1\)/u);
    assert.match(page1.markdown, /Read the spec carefully/u);

    // Out-of-range page & invalid option combo fail cleanly.
    await assert.rejects(warm.taskRead(pid2, "1.1P", { pages: "2" }), (error) => error instanceof CliError && error.category === "usage");
    await assert.rejects(warm.taskRead(pid2, "1.1P", { outline: true, section: "Overview" }), (error) => error instanceof CliError && error.category === "usage");
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_application_lazily_cleans_legacy_uncached_markdown_sheet_without_network(): Promise<void> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-legacy-sheet-"));
  const baseUrl = "https://school.example.edu";
  const username = "student";
  let networkHits = 0;
  const http = new HttpClient({
    baseUrl,
    credentials: { username, accessToken: "secret" },
    fetch: async () => {
      networkHits += 1;
      throw new Error("legacy cached sheet must be cleaned locally without network re-download");
    },
  });
  const cache = new ReadCache({ cacheDir });
  try {
    // Seed projects + unit + a legacy pre-PR-#15 uncleaned sheet file (no `cleaned` or `pageRanges` fields).
    await cache.setProjects(baseUrl, username, false, [{
      id: 5183,
      unit: { id: 15, code: "FIT1061", name: "AI", my_role: "Student", start_date: null, end_date: null, active: true, allow_flexible_dates: null },
      target_grade: null,
      portfolio_available: null,
      user_id: null,
      unit_id: 15,
    }]);
    await cache.setUnit(baseUrl, username, {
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
      task_definitions: [{
        id: 27,
        abbreviation: "P1",
        name: "Search",
        description: null,
        target_grade: null,
        start_date: null,
        target_date: null,
        due_date: null,
        is_graded: null,
        max_quality_pts: null,
        has_task_sheet: true,
        has_task_resources: false,
        upload_requirements: [],
        grade_due_dates: {},
        grade_start_dates: {},
      }],
    });
    const sheetHash = createHash("sha256").update([baseUrl, username, "15", "27"].join("\0")).digest("hex");
    await mkdir(join(cacheDir, "sheets"), { recursive: true });
    const legacyEpoch = await cache.readOrInitEpoch(baseUrl, username);
    const legacyHeader = `<!-- ontrack-sheet-cache:1 ${JSON.stringify({ fetchedAt: Date.now(), epoch: legacyEpoch, pages: 2, verifiedProjects: [5183] })} -->`;
    const legacyBody = [
      "# FIT1061 P1 Task Sheet",
      "",
      "##### +",
      "## Overview",
      "Solve the\u200B problem.",
      "",
      "",
      "<!-- PAGE_BREAK -->",
      "## Submission",
      "Upload report.pdf.",
    ].join("\n");
    await writeFile(join(cacheDir, "sheets", `${sheetHash}.md`), `${legacyHeader}\n${legacyBody}\n`, "utf8");

    const app = new OnTrackApplication(
      { current: session(username) },
      new OnTrackClient(http),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache },
    );

    const full = await app.taskRead(5183, "P1") as { markdown: string };
    assert.doesNotMatch(full.markdown, /##### \+|PAGE_BREAK|\u200B|\n{3,}/u);
    assert.match(full.markdown, /## Overview\nSolve the problem\./u);
    assert.match(full.markdown, /## Submission\nUpload report\.pdf\./u);

    const outline = await app.taskRead(5183, "P1", { outline: true }) as { markdown: string };
    assert.match(outline.markdown, /- Overview/u);
    assert.match(outline.markdown, /- Submission/u);
    assert.doesNotMatch(outline.markdown, /\+/u);

    const page2 = await app.taskRead(5183, "P1", { pages: "2" }) as { markdown: string };
    assert.match(page2.markdown, /page 2 of 2/u);
    assert.match(page2.markdown, /Upload report\.pdf\./u);
    assert.doesNotMatch(page2.markdown, /Solve the problem/u);

    assert.equal(networkHits, 0, "legacy sheet cache upgrade must not force a network request");
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_application_retriggers_pdf_conversion_for_legacy_unpaginated_sheet_when_pages_requested(): Promise<void> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-legacy-unpaginated-"));
  const baseUrl = "https://school.example.edu";
  const username = "student";
  const pdf = textPdf(["Freshly reconverted page 1"]);
  let sawConditionalHeader = false;
  let pdfDownloads = 0;
  const http = new HttpClient({
    baseUrl,
    credentials: { username, accessToken: "secret" },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/api/projects/5183") {
        return Response.json({
          id: 5183,
          unit: { id: 15, code: "FIT1061", name: "AI" },
          tasks: [{ id: 21, task_definition_id: 27, status: "working_on_it" }],
        });
      }
      if (url.pathname === "/api/units/15") {
        return Response.json({
          id: 15,
          code: "FIT1061",
          name: "AI",
          task_definitions: [{ id: 27, abbreviation: "P1", name: "Search", has_task_sheet: true }],
        });
      }
      if (url.pathname === "/api/units/15/task_definitions/27/task_pdf") {
        if (request.headers.get("If-None-Match")) {
          sawConditionalHeader = true;
          return new Response(null, { status: 304, headers: { ETag: '"legacy-v1"' } });
        }
        pdfDownloads += 1;
        return new Response(Buffer.from(pdf), {
          headers: {
            "Content-Type": "application/pdf",
            "Content-Disposition": "attachment; filename=FIT1061-P1.pdf",
            ETag: '"legacy-v1"',
          },
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  const cache = new ReadCache({ cacheDir });
  try {
    // Seed a legacy pre-PR-#15 multi-page cached sheet (pages: 2, ETag set, NO cleaned flag, NO PAGE_BREAK markers).
    await cache.setProjects(baseUrl, username, false, [{
      id: 5183,
      unit: { id: 15, code: "FIT1061", name: "AI", my_role: "Student", start_date: null, end_date: null, active: true, allow_flexible_dates: null },
      target_grade: null,
      portfolio_available: null,
      user_id: null,
      unit_id: 15,
    }]);
    await cache.setUnit(baseUrl, username, {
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
      task_definitions: [{
        id: 27,
        abbreviation: "P1",
        name: "Search",
        description: null,
        target_grade: null,
        start_date: null,
        target_date: null,
        due_date: null,
        is_graded: null,
        max_quality_pts: null,
        has_task_sheet: true,
        has_task_resources: false,
        upload_requirements: [],
        grade_due_dates: {},
        grade_start_dates: {},
      }],
    });
    const sheetHash = createHash("sha256").update([baseUrl, username, "15", "27"].join("\0")).digest("hex");
    await mkdir(join(cacheDir, "sheets"), { recursive: true });
    const legacyEpoch = await cache.readOrInitEpoch(baseUrl, username);
    const legacyHeader = `<!-- ontrack-sheet-cache:1 ${JSON.stringify({ fetchedAt: 0, epoch: legacyEpoch, pages: 2, etag: '"legacy-v1"', verifiedProjects: [5183] })} -->`;
    await writeFile(
      join(cacheDir, "sheets", `${sheetHash}.md`),
      `${legacyHeader}\n# FIT1061 P1 Task Sheet\n\nLegacy unpaginated multi-page body.\n`,
      "utf8",
    );

    const app = new OnTrackApplication(
      { current: session(username) },
      new OnTrackClient(http),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache },
    );

    // A non-paginated read may revalidate 304 and rewrite the legacy cache without clobbering pagination state.
    const full = await app.taskRead(5183, "P1") as { markdown: string };
    assert.equal(sawConditionalHeader, true, "non-paginated stale read can revalidate with 304");
    assert.equal(pdfDownloads, 0);
    assert.match(full.markdown, /Legacy unpaginated multi-page body/u);

    // Requesting --pages on that unpaginated multi-page cache must bypass both fresh cache AND 304
    // and download + reconvert the PDF fresh.
    sawConditionalHeader = false;
    const page1 = await app.taskRead(5183, "P1", { pages: "1" }) as { markdown: string };
    assert.equal(sawConditionalHeader, false, "legacy unpaginated cache must bypass If-None-Match 304 on --pages");
    assert.equal(pdfDownloads, 1, "legacy unpaginated cache must download and reconvert PDF fresh");
    assert.match(page1.markdown, /Freshly reconverted page 1/u);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}
