import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createUi, VERBS, type Choice, type Ui } from "@bunizao/cli-kit";

import { OnTrackApplication } from "../src/application.js";
import { executeCli, type ChatSendConfirmation, type CliApplication } from "../src/cli-app.js";
import { CliError } from "../src/errors.js";
import { HttpClient } from "../src/http.js";
import { OnTrackClient } from "../src/ontrack.js";
import { ReadCache } from "../src/read-cache.js";
import type { TaskSubmissionPlan } from "../src/submission.js";
import { createClock } from "../src/time.js";

interface Call {
  readonly name: keyof CliApplication;
  readonly args: readonly unknown[];
}

function fakeApplication(): { readonly app: CliApplication; readonly calls: Call[] } {
  const calls: Call[] = [];
  const value = (name: keyof CliApplication, result: unknown) => async (...args: unknown[]): Promise<unknown> => {
    calls.push({ name, args });
    return result;
  };
  const submissionPlan: TaskSubmissionPlan = {
    projectId: 7,
    taskDefinitionId: 12,
    task: "1.1",
    previousStatus: "working_on_it",
    type: "ready_for_feedback",
    acceptTiiEula: false,
    uploads: [],
  };
  const chatPlan: ChatSendConfirmation = { projectId: 7, taskDefinitionId: 12, task: "1.1", message: "Hello" };
  return {
    app: {
      resolveProject: value("resolveProject", 7) as CliApplication["resolveProject"],
      user: value("user", { username: "student", auth_token: "secret" }),
      authCheck: value("authCheck", { username: "student" }),
      projects: value("projects", [{ id: 7, unit: { code: "FIT1045" } }]),
      project: value("project", { id: 7 }),
      tasks: value("tasks", [{ task: "1.1", status: "working_on_it" }]),
      taskShow: value("taskShow", { task: "1.1" }),
      resourcesDownload: value("resourcesDownload", { archive_path: "/tmp/resources.zip" }),
      taskSheetDownload: value("taskSheetDownload", { file_path: "/tmp/task.pdf" }),
      taskResourcesDownload: value("taskResourcesDownload", { file_path: "/tmp/resources.zip" }),
      taskRead: value("taskRead", { markdown: "# Task\n" }),
      taskState: value("taskState", { status: "working_on_it" }),
      prepareTaskSubmission: value("prepareTaskSubmission", submissionPlan) as CliApplication["prepareTaskSubmission"],
      submitTask: value("submitTask", { status: "ready_for_feedback" }) as CliApplication["submitTask"],
      chats: value("chats", [{ task: "1.1", unread_comments: 1 }]),
      chatMarkRead: value("chatMarkRead", { marked_read: true }),
      prepareChatSend: value("prepareChatSend", chatPlan) as CliApplication["prepareChatSend"],
      chatSend: value("chatSend", { message: "Hello" }) as CliApplication["chatSend"],
      roles: value("roles", []),
    },
    calls,
  };
}

type CliDependencies = Parameters<typeof executeCli>[1];

function dependencies(
  app: CliApplication,
  options: Omit<CliDependencies, "application">,
): CliDependencies {
  return { application: async () => app, ...options };
}

export async function test_normalized_nouns_and_arity_defaults_reach_the_application(): Promise<void> {
  const { app, calls } = fakeApplication();
  for (const argv of [
    ["units"],
    ["courses", "FIT1045"],
    ["projects", "7"],
    ["tasks", "FIT1045", "--status", "rediscuss"],
    ["tasks", "FIT1045", "1.1"],
    ["chats", "FIT1045"],
    ["chats", "FIT1045", "1.1", "--yes"],
    ["roles"],
  ]) {
    const result = await executeCli(argv, dependencies(app, { version: "1.0.0" }));
    assert.equal(result.exitCode, 0, `${argv.join(" ")}: ${result.stderr}`);
  }
  assert.deepEqual(calls.map(({ name }) => name), [
    "projects", "resolveProject", "project", "project", "resolveProject", "tasks",
    "resolveProject", "taskShow", "resolveProject", "chats", "resolveProject", "chats", "roles",
  ]);
}

export async function test_help_version_and_command_description_are_machine_clean(): Promise<void> {
  const { app, calls } = fakeApplication();
  for (const argv of [["--help"], ["-h"], ["help", "tasks"], ["-V"]]) {
    const result = await executeCli(argv, dependencies(app, { version: "1.2.3" }));
    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, "");
    assert.ok(result.stdout.length > 0);
  }
  const described = await executeCli(["commands", "--json"], dependencies(app, { version: "1.2.3" }));
  const tree = JSON.parse(described.stdout) as {
    commands: Array<{
      name: string;
      commands: Array<{
        name: string;
        verb?: string;
        mutating: boolean;
        positionals: Array<{ name: string; enumValues?: string[] }>;
        options: Array<{ flags: string; enumValues?: string[] }>;
      }>;
    }>;
  };
  const verbs = tree.commands.flatMap((noun) => noun.commands.map((command) => command.verb).filter(Boolean));
  assert.equal(verbs.every((verb) => VERBS.includes(verb as typeof VERBS[number])), true);
  assert.equal(tree.commands.flatMap((noun) => noun.commands).every((command) => typeof command.mutating === "boolean"), true);
  const taskCommands = tree.commands.find((command) => command.name === "tasks")?.commands ?? [];
  assert.deepEqual(
    taskCommands.find((command) => command.name === "set")?.positionals.find((argument) => argument.name === "state")?.enumValues,
    ["not_started", "working_on_it", "need_help"],
  );
  assert.deepEqual(
    taskCommands.find((command) => command.name === "submit")?.options.find((option) => option.flags === "--type <type>")?.enumValues,
    ["ready_for_feedback", "need_help", "assess_in_portfolio"],
  );
  assert.deepEqual(calls, []);
}

export async function test_variadic_status_filters_preserve_omitted_list_verb(): Promise<void> {
  for (const argv of [
    ["--json", "tasks", "FIT1045", "--status", "complete", "rediscuss"],
    ["--output", "tasks", "tasks", "FIT1045", "--status", "complete", "rediscuss"],
  ]) {
    const { app, calls } = fakeApplication();
    const result = await executeCli(argv, dependencies(app, { version: "1.0.0" }));

    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(calls, [
      { name: "resolveProject", args: ["FIT1045"] },
      { name: "tasks", args: [7, { statuses: ["complete", "rediscuss"] }] },
    ]);
  }
}

export async function test_output_defaults_to_json_for_pipes_and_table_for_terminals(): Promise<void> {
  const pipedApp = fakeApplication().app;
  const piped = await executeCli(["units"], dependencies(pipedApp, { version: "1.0.0", stdoutIsTty: false }));
  assert.deepEqual(JSON.parse(piped.stdout), [{ id: 7, unit: { code: "FIT1045" } }]);
  const terminalApp = fakeApplication().app;
  const terminal = await executeCli(["units"], dependencies(terminalApp, { version: "1.0.0", stdoutIsTty: true }));
  // A table shows the columns that identify a unit, reaching into the nested unit.
  assert.match(terminal.stdout, /^project\s+code\s+name/mu);
  assert.match(terminal.stdout, /^7\s+FIT1045/mu);
  const yamlApp = fakeApplication().app;
  const yaml = await executeCli(["units", "--yaml"], dependencies(yamlApp, { version: "1.0.0" }));
  assert.match(yaml.stdout, /code: FIT1045/u);
}

export async function test_mcp_status_table_shows_when_the_session_renews(): Promise<void> {
  const status = {
    url: "https://ontrack-mcp.someone.workers.dev/mcp",
    version: "0.5.0",
    session: { username: "student", refresh_expires_at: "2026-11-26T05:00:20.000Z", okta_blocked: null, next_alarm_at: "2026-11-24T05:00:20.000Z" },
  };
  const run = (stdoutIsTty: boolean) => executeCli(["mcp", "status"], dependencies(fakeApplication().app,
    { version: "1.0.0", stdoutIsTty, stdoutColumns: 80, mcpStatus: async () => status }));
  const terminal = await run(true);
  assert.match(terminal.stdout, /^user\s+refresh until\s+renews at\s+okta blocked$/mu);
  assert.match(terminal.stdout, /^student\s+2026-11-26T05:00:20\.000Z\s+2026-11-24T05:00:20\.000Z$/mu);
  assert.deepEqual(JSON.parse((await run(false)).stdout), status);
}

export async function test_mcp_pair_prints_the_code_and_unknown_actions_name_all_three(): Promise<void> {
  const paired = { url: "https://ontrack-mcp.someone.workers.dev/mcp", pairing_code: "ABCD2345" };
  const deps = (stdoutIsTty: boolean) => dependencies(fakeApplication().app, { version: "1.0.0", stdoutIsTty, mcpPair: async () => paired });
  assert.deepEqual(JSON.parse((await executeCli(["mcp", "pair"], deps(false))).stdout), paired);
  for (const action of ["token", "constructor", "__proto__"]) {
    const unknown = await executeCli(["mcp", action], deps(false));
    assert.equal(unknown.exitCode, 2);
    assert.match(unknown.stdout + unknown.stderr, /use deploy, pair or status/u);
  }
}

export async function test_output_flags_are_exclusive_and_fields_filter_top_level_values(): Promise<void> {
  const conflictApp = fakeApplication().app;
  const conflict = await executeCli(["units", "--json", "--yaml"], dependencies(conflictApp, { version: "1.0.0" }));
  assert.equal(conflict.exitCode, 2);
  assert.equal(conflict.stdout, "");
  assert.equal(conflict.stderr, "error: --json, --yaml, and --table are mutually exclusive.\n");
  const selectedApp = fakeApplication().app;
  const selected = await executeCli(["units", "--fields", "id"], dependencies(selectedApp, { version: "1.0.0" }));
  assert.deepEqual(JSON.parse(selected.stdout), [{ id: 7 }]);
}

export async function test_mutations_require_yes_and_dry_run_never_resolves_the_application(): Promise<void> {
  for (const argv of [
    ["tasks", "set", "7", "1.1", "working_on_it"],
    ["tasks", "submit", "7", "1.1", "--file", "/tmp/report.pdf"],
    ["chats", "send", "7", "1.1", "--message", "Hello"],
    ["chats", "mark-read", "7", "1.1"],
    ["chats", "read", "7", "1.1"],
  ]) {
    const { app, calls } = fakeApplication();
    const rejected = await executeCli(argv, dependencies(app, { version: "1.0.0", interactive: false }));
    assert.equal(rejected.exitCode, 2, argv.join(" "));
    assert.deepEqual(calls, [], argv.join(" "));
    const dryRun = await executeCli([...argv, "--dry-run"], dependencies(app, { version: "1.0.0", interactive: false }));
    assert.equal(dryRun.exitCode, 0, argv.join(" "));
    assert.match(dryRun.stderr, /task|chat/i);
    assert.deepEqual(calls, [], argv.join(" "));
  }
}

export async function test_yes_executes_mutations_and_task_read_remains_non_mutating(): Promise<void> {
  const { app, calls } = fakeApplication();
  const sent = await executeCli(["chats", "send", "7", "1.1", "--message", "Hello", "--yes"], dependencies(app, { version: "1.0.0", interactive: false }));
  assert.equal(sent.exitCode, 0);
  assert.deepEqual(calls.map(({ name }) => name), ["prepareChatSend", "chatSend"]);
  calls.length = 0;
  const read = await executeCli(["tasks", "read", "7", "1.1"], dependencies(app, { version: "1.0.0", interactive: false }));
  assert.equal(read.stdout, "# Task\n");
  assert.deepEqual(calls.map(({ name }) => name), ["taskRead"]);
  calls.length = 0;
  let diagnostic = "";
  const chatRead = await executeCli(["chats", "read", "7", "1.1", "--yes"], dependencies(app, {
    version: "1.0.0",
    interactive: false,
    onDiagnostic: (message) => { diagnostic += message; },
  }));
  assert.equal(chatRead.exitCode, 0);
  assert.match(diagnostic, /marks non-discussion comments read/u);
  assert.deepEqual(calls.map(({ name }) => name), ["chats"]);
}

export async function test_errors_use_the_shared_vocabulary_exit_codes_and_one_rendering(): Promise<void> {
  const { app } = fakeApplication();
  const authApp: CliApplication = { ...app, user: async () => { throw new CliError("auth", "Session expired."); } };
  const auth = await executeCli(["user"], dependencies(authApp, { version: "1.0.0" }));
  assert.equal(auth.exitCode, 3);
  assert.deepEqual(JSON.parse(auth.stderr), {
    ok: false,
    error: { code: "auth", message: "Session expired." },
    exit_code: 3,
  });
  const missingApp: CliApplication = { ...app, user: async () => { throw new CliError("not_found", "User not found."); } };
  const missing = await executeCli(["user", "--json"], dependencies(missingApp, { version: "1.0.0" }));
  assert.equal(missing.exitCode, 4);
  assert.equal(JSON.parse(missing.stderr).error.code, "not_found");
  const usage = await executeCli(["task"], dependencies(app, { version: "1.0.0" }));
  assert.equal(usage.exitCode, 2);
  assert.equal(usage.stdout, "");
  assert.equal(usage.stderr.split("\n").filter((line) => line.includes("error")).length, 1);
}

export async function test_old_singular_command_groups_are_removed(): Promise<void> {
  const { app } = fakeApplication();
  for (const command of ["project", "task", "resources"]) {
    const result = await executeCli([command], dependencies(app, { version: "1.0.0" }));
    assert.equal(result.exitCode, 2);
  }
}

export async function test_auth_login_modes_are_explicit_and_mutually_exclusive(): Promise<void> {
  const { app } = fakeApplication();
  const modes: unknown[] = [];
  const deps = dependencies(app, {
    version: "1.0.0",
    authLogin: async (mode) => { modes.push(mode); return { username: "student" }; },
  });
  for (const flag of ["--browser", "--reuse-browser", "--paste", "--okta"]) {
    const result = await executeCli(["auth", "login", flag, "--json"], deps);
    assert.equal(result.exitCode, 0, result.stderr);
  }
  assert.deepEqual(modes, ["browser", "reuse", "paste", "okta"]);
  const invalid = await executeCli(["auth", "login", "--browser", "--paste", "--json"], deps);
  assert.equal(invalid.exitCode, 2);
  const withOkta = await executeCli(["auth", "login", "--okta", "--paste", "--json"], deps);
  assert.equal(withOkta.exitCode, 2);
  assert.equal(modes.length, 4);
}

export async function test_local_status_renewal_and_doctor_do_not_enter_interactive_authentication(): Promise<void> {
  const { app, calls } = fakeApplication();
  const used: string[] = [];
  const deps = dependencies(app, {
    version: "1.0.0",
    authLogin: async () => { throw new Error("must not sign in interactively"); },
    authLocalStatus: async () => { used.push("local"); return { cache_encrypted: true }; },
    authRenew: async () => { used.push("renew"); return { projects: 1 }; },
    doctor: async (live, cookies) => { used.push(`doctor:${live}:${cookies}`); return { ok: true }; },
  });
  for (const argv of [["auth", "status", "--local"], ["auth", "renew"], ["auth", "keepalive"], ["doctor"], ["doctor", "--live", "--cookies"]]) {
    const result = await executeCli([...argv, "--json"], deps);
    assert.equal(result.exitCode, 0, result.stderr);
  }
  assert.deepEqual(used, ["local", "renew", "renew", "doctor:false:false", "doctor:true:true"]);
  assert.equal(calls.length, 0);
}

export async function test_doctor_prints_its_report_and_exits_with_the_auth_code_when_a_check_fails(): Promise<void> {
  const { app } = fakeApplication();
  const failing: unknown[] = [
    { site: { reachable: false }, auth: { cache_present: true } },
    { site: { reachable: true }, auth: { error: { code: "auth" } } },
    { site: { reachable: true }, auth: { cache_present: true }, live_session: { authenticated: false } },
  ];
  for (const report of failing) {
    const result = await executeCli(["doctor", "--json"], dependencies(app, { version: "1.0.0", doctor: async () => report }));
    assert.equal(result.exitCode, 3);
    assert.deepEqual(JSON.parse(result.stdout), report);
  }
  const healthy = { site: { reachable: true }, auth: { cache_present: false }, live_session: { authenticated: true } };
  assert.equal((await executeCli(["doctor", "--json"], dependencies(app, { version: "1.0.0", doctor: async () => healthy }))).exitCode, 0);
}

export async function test_combined_short_output_flag_does_not_misroute_dispatch(): Promise<void> {
  const { app, calls } = fakeApplication();
  const explicit = await executeCli(["-yo", "tasks", "courses", "list", "--json"], dependencies(app, { version: "1.0.0" }));
  assert.equal(explicit.exitCode, 0, explicit.stderr);
  assert.equal(explicit.output, "tasks");
  assert.deepEqual(calls.map(({ name }) => name), ["projects"]);

  calls.length = 0;
  const implicit = await executeCli(["-yo", "tasks", "courses", "--json"], dependencies(app, { version: "1.0.0" }));
  assert.equal(implicit.exitCode, 0, implicit.stderr);
  assert.equal(implicit.output, "tasks");
  assert.deepEqual(calls.map(({ name }) => name), ["projects"]);

  calls.length = 0;
  const invalid = await executeCli(["-fo", "tasks", "courses", "list", "--json"], dependencies(app, { version: "1.0.0" }));
  assert.equal(invalid.exitCode, 2);
  assert.equal(calls.length, 0);
}

export async function test_message_values_ending_in_o_never_bypass_dry_run_and_send_chat(): Promise<void> {
  for (const argv of [
    ["chats", "send", "7", "1.1", "--message", "-hello", "--dry-run", "--yes"],
    ["chats", "send", "7", "1.1", "--message", "-foo", "--dry-run", "--yes"],
    ["chats", "send", "7", "1.1", "--message=-yo", "--dry-run", "--yes"],
    ["chats", "send", "7", "1.1", "--message=-h", "--dry-run", "--yes"],
  ]) {
    const { app, calls } = fakeApplication();
    const result = await executeCli(argv, dependencies(app, { version: "1.0.0" }));
    assert.equal(result.exitCode, 0, `${argv.join(" ")}: ${result.stderr}`);
    assert.equal(result.output, undefined, `${argv.join(" ")} must not rewrite message into -o`);
    assert.match(result.stderr, /Send a chat message/u);
    assert.equal(calls.length, 0, `${argv.join(" ")} must make zero application calls`);
  }

  // Even when Commander rejects a bare `-yo` option value as an option missing an argument,
  // our pre-parser must not split it into `-y -o` or execute chatSend.
  const { app, calls } = fakeApplication();
  const bareYo = await executeCli(
    ["chats", "send", "7", "1.1", "--message", "-yo", "--dry-run", "--yes"],
    dependencies(app, { version: "1.0.0" }),
  );
  assert.equal(bareYo.exitCode, 2);
  assert.equal(bareYo.output, undefined);
  assert.equal(calls.length, 0);
}

export async function test_mutating_commands_resolve_unit_codes_live(): Promise<void> {
  const { app, calls } = fakeApplication();
  const deps = dependencies(app, { version: "1.0.0" });
  const mutatingInvocations: readonly (readonly string[])[] = [
    ["tasks", "set", "FIT2004", "1.1", "working_on_it", "--yes"],
    ["tasks", "submit", "FIT2004", "1.1", "--file", "report.pdf", "--yes"],
    ["chats", "read", "FIT2004", "1.1", "--yes"],
    ["chats", "mark-read", "FIT2004", "1.1", "--yes"],
    ["chats", "send", "FIT2004", "1.1", "--message", "hi", "--yes"],
  ];
  for (const argv of mutatingInvocations) {
    calls.length = 0;
    const result = await executeCli(argv, deps);
    assert.equal(result.exitCode, 0, `${argv.join(" ")}: ${result.stderr}`);
    const resolveCall = calls.find((call) => call.name === "resolveProject");
    assert.deepEqual(resolveCall?.args, ["FIT2004", { live: true }], `${argv.join(" ")} must resolve unit codes live`);
  }

  calls.length = 0;
  const readResult = await executeCli(["tasks", "list", "FIT2004", "--json"], deps);
  assert.equal(readResult.exitCode, 0, readResult.stderr);
  const readResolve = calls.find((call) => call.name === "resolveProject");
  assert.deepEqual(readResolve?.args, ["FIT2004"], "read commands may use cached project resolution");
}

export async function test_interactive_pickers_resolve_units_and_tasks_live_for_mutating_commands(): Promise<void> {
  const makePromptUi = (seenChoices?: Array<{ message: string; choices: readonly Choice<unknown>[] }>): Ui => {
    const base = createUi({ interactive: false });
    return {
      ...base,
      interactive: true,
      select: (async <T,>(message: string, choices: readonly Choice<T>[]): Promise<T> => {
        seenChoices?.push({ message, choices });
        return choices[0]!.value;
      }) as Ui["select"],
      text: async () => "report.pdf",
    };
  };

  // 1. All 5 mutating commands prompt unit + task pickers with `{ live: true }`.
  const { app: baseApp, calls } = fakeApplication();
  const app: CliApplication = {
    ...baseApp,
    projects: async (options) => {
      calls.push({ name: "projects", args: [options] });
      return [{ id: 7, unit: { code: "FIT1045", name: "Programming" } }];
    },
    tasks: async (projectId, options) => {
      calls.push({ name: "tasks", args: [projectId, options] });
      return [{ task: "1.1", abbreviation: "1.1", name: "Intro", status: "working_on_it", status_label: "Working on it" }];
    },
  };
  const mutatingPromptInvocations: readonly (readonly string[])[] = [
    ["chats", "send", "--message", "hi", "--yes"],
    ["chats", "read", "--yes"],
    ["chats", "mark-read", "--yes"],
    ["tasks", "set", "--yes"],
    ["tasks", "submit", "--yes"],
  ];
  for (const argv of mutatingPromptInvocations) {
    calls.length = 0;
    const result = await executeCli(argv, dependencies(app, { version: "1.0.0", ui: makePromptUi(), interactive: true }));
    assert.equal(result.exitCode, 0, `${argv.join(" ")}: ${result.stderr}`);
    const projectsCall = calls.find((call) => call.name === "projects");
    const taskCall = calls.find((call) => call.name === "tasks");
    const resolveCalls = calls.filter((call) => call.name === "resolveProject");
    assert.deepEqual(projectsCall?.args, [{ includeInactive: false, live: true }], `${argv.join(" ")} unit picker must load live projects`);
    assert.deepEqual(taskCall?.args, [7, { statuses: [], live: true }], `${argv.join(" ")} task picker must load live tasks`);
    for (const resolveCall of resolveCalls) {
      assert.equal((resolveCall.args[1] as { live?: boolean } | undefined)?.live, true, `${argv.join(" ")} must resolve unit live`);
    }
  }

  // Non-mutating interactive task picker continues to allow cached reads.
  calls.length = 0;
  const readPrompt = await executeCli(
    ["tasks", "show", "FIT2004", "--json"],
    dependencies(app, { version: "1.0.0", ui: makePromptUi(), interactive: true }),
  );
  assert.equal(readPrompt.exitCode, 0, readPrompt.stderr);
  assert.deepEqual(calls.find((call) => call.name === "resolveProject")?.args, ["FIT2004"]);
  assert.deepEqual(calls.find((call) => call.name === "tasks")?.args, [7, { statuses: [] }]);

  // 2. Real OnTrackApplication + stale ReadCache: interactive `chats send FIT2004` must NOT show tasks
  // from stale cached semester project 202 when live upstream moved FIT2004 to project 303.
  const cacheDir = await mkdtemp(join(tmpdir(), "ontrack-cli-live-picker-"));
  const cache = new ReadCache({ cacheDir });
  const baseUrl = "https://school.example.edu";
  const username = "student";
  const postedUrls: string[] = [];
  try {
    await cache.setProjects(baseUrl, username, false, [{
      id: 202,
      unit: { id: 20, code: "FIT2004", name: "Algorithms S1", my_role: "Student", start_date: null, end_date: null, active: true, allow_flexible_dates: null },
      target_grade: null,
      portfolio_available: null,
      user_id: null,
      unit_id: 20,
    }]);
    await cache.setProject(baseUrl, username, 202, {
      id: 202,
      unit: { id: 20, code: "FIT2004", name: "Algorithms S1", my_role: "Student", start_date: null, end_date: null, active: true, allow_flexible_dates: null },
      target_grade: null,
      submitted_grade: null,
      compile_portfolio: null,
      portfolio_available: null,
      uses_draft_learning_summary: null,
      flexible_dates: false,
      special_consideration_days: 0,
      tasks: [{
        id: 1001,
        task_definition_id: 77,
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
        num_new_comments: 0,
      }],
    });
    await cache.setUnit(baseUrl, username, {
      id: 20,
      code: "FIT2004",
      name: "Algorithms S1",
      my_role: "Student",
      start_date: null,
      end_date: null,
      active: true,
      allow_flexible_dates: null,
      description: null,
      grade_definitions: [],
      task_definitions: [{
        id: 77,
        abbreviation: "1.1P",
        name: "Old Semester Task",
        description: null,
        target_grade: null,
        start_date: null,
        target_date: null,
        due_date: null,
        is_graded: null,
        max_quality_pts: null,
        has_task_sheet: false,
        has_task_resources: false,
        upload_requirements: [],
        grade_due_dates: {},
        grade_start_dates: {},
      }],
    });

    const http = new HttpClient({
      baseUrl,
      credentials: { username, accessToken: "secret" },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.pathname === "/api/projects") {
          return Response.json([{ id: 303, unit: { id: 30, code: "FIT2004", name: "Algorithms S2", active: true } }]);
        }
        if (url.pathname === "/api/projects/303") {
          return Response.json({
            id: 303,
            unit: { id: 30, code: "FIT2004", name: "Algorithms S2", active: true },
            tasks: [{ id: 2002, task_definition_id: 88, status: "working_on_it" }],
          });
        }
        if (url.pathname === "/api/units/30") {
          return Response.json({
            id: 30,
            code: "FIT2004",
            name: "Algorithms S2",
            task_definitions: [{ id: 88, abbreviation: "2.1P", name: "Live Semester Task" }],
          });
        }
        if (request.method === "POST" && url.pathname === "/api/projects/303/task_def_id/88/comments") {
          postedUrls.push(url.pathname);
          return Response.json({
            id: 500,
            comment: "hi",
            has_attachment: false,
            type: "text",
            is_new: false,
            reply_to_id: null,
            author: { id: 1, first_name: "Ada", last_name: "Student", email: "student@example.edu" },
            recipient: { id: 2, first_name: "Grace", last_name: "Tutor", email: "tutor@example.edu" },
            created_at: "2026-07-28T04:00:00Z",
            recipient_read_time: null,
          });
        }
        return Response.json({ error: `unexpected ${request.method} ${url.pathname}` }, { status: 404 });
      },
    });
    const realApp = new OnTrackApplication(
      { current: { baseUrl, username } },
      new OnTrackClient(http),
      createClock("2026-07-28T04:00:00Z"),
      undefined,
      { cache },
    );
    const seenChoices: Array<{ message: string; choices: readonly Choice<unknown>[] }> = [];
    const liveSend = await executeCli(
      ["chats", "send", "FIT2004", "--message", "hi", "--yes", "--json"],
      dependencies(realApp, { version: "1.0.0", ui: makePromptUi(seenChoices), interactive: true }),
    );
    assert.equal(liveSend.exitCode, 0, liveSend.stderr);
    assert.equal(seenChoices.length, 1);
    assert.equal(seenChoices[0]!.message, "Which task?");
    assert.deepEqual(
      seenChoices[0]!.choices.map((choice) => choice.value),
      ["2.1P"],
      "interactive task picker for mutating command must show tasks from live project 303, never stale cached project 202",
    );
    assert.deepEqual(postedUrls, ["/api/projects/303/task_def_id/88/comments"]);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

export async function test_interactive_task_picker_pins_resolved_project_id_for_command_execution(): Promise<void> {
  const cases: readonly { readonly argv: readonly string[]; readonly targetCall: keyof CliApplication }[] = [
    { argv: ["chats", "send", "FIT2004", "--message", "hi", "--yes"], targetCall: "prepareChatSend" },
    { argv: ["chats", "read", "FIT2004", "--yes"], targetCall: "chats" },
    { argv: ["chats", "mark-read", "FIT2004", "--yes"], targetCall: "chatMarkRead" },
    { argv: ["tasks", "set", "FIT2004", "--yes"], targetCall: "taskState" },
    { argv: ["tasks", "submit", "FIT2004", "--yes"], targetCall: "prepareTaskSubmission" },
  ];

  for (const { argv, targetCall } of cases) {
    let resolvedId = 202;
    const { app: baseApp, calls } = fakeApplication();
    const app: CliApplication = {
      ...baseApp,
      resolveProject: async (reference, options) => {
        calls.push({ name: "resolveProject", args: options ? [reference, options] : [reference] });
        return resolvedId;
      },
      tasks: async (projectId, options) => {
        calls.push({ name: "tasks", args: [projectId, options] });
        return [{ task: "1.1", abbreviation: "1.1", name: "Task in 202", status: "working_on_it", status_label: "Working on it" }];
      },
    };
    const baseUi = createUi({ interactive: false });
    const ui: Ui = {
      ...baseUi,
      interactive: true,
      select: (async <T,>(message: string, choices: readonly Choice<T>[]): Promise<T> => {
        if (message === "Which task?") {
          // Simulate upstream enrollment changing FIT2004 from project 202 -> 303 while picker is open.
          resolvedId = 303;
        }
        return choices[0]!.value;
      }) as Ui["select"],
      text: async () => "report.pdf",
    };

    const result = await executeCli(argv, dependencies(app, { version: "1.0.0", ui, interactive: true }));
    assert.equal(result.exitCode, 0, `${argv.join(" ")}: ${result.stderr}`);
    const resolveCalls = calls.filter((call) => call.name === "resolveProject");
    assert.equal(resolveCalls.length, 1, `${argv.join(" ")} must resolve FIT2004 once and pin it across command execution`);
    assert.deepEqual(resolveCalls[0]?.args, ["FIT2004", { live: true }]);
    const mutationCall = calls.find((call) => call.name === targetCall);
    assert.equal(mutationCall?.args[0], 202, `${argv.join(" ")} must target pinned project 202, never re-resolved 303`);
  }
}

export async function test_cli_compact_flag_commands_json_and_task_read_slicing(): Promise<void> {
  const { app, calls } = fakeApplication();
  const commands = await executeCli(["commands", "--json"], dependencies(app, { version: "1.0.0" }));
  assert.equal(commands.exitCode, 0, commands.stderr);
  assert.equal(commands.stdout.includes("\n  "), false, "commands --json must emit compact single-line JSON");
  assert.equal((JSON.parse(commands.stdout) as { name: string }).name, "ontrack");

  const richApp: CliApplication = {
    ...app,
    project: async () => ({
      project: { id: 7, unit: { id: 9, code: "FIT1045", name: "Algorithms", my_role: null }, target_grade: 3, compile_portfolio: false, tasks: [{ id: 1, task_definition_id: 2, times_assessed: 2 }] },
      unit: { summary: { id: 9, code: "FIT1045", name: "Algorithms", my_role: null }, description: null, task_definitions: [{ id: 2, abbreviation: "1.1" }] },
      tasks: [{ id: 1, task_definition_id: 2, abbreviation: "1.1", name: "Intro", status: "complete", status_label: "Complete", due_date: "2026-08-01", deadline: "2026-08-01", grade: null, grade_label: "-", extensions: 0, quality_pts: -1, is_overdue: false, is_discuss_overdue: false }],
    }),
  };
  const compactUnit = await executeCli(["courses", "show", "7", "--json", "--compact"], dependencies(richApp, { version: "1.0.0" }));
  assert.equal(compactUnit.exitCode, 0, compactUnit.stderr);
  assert.equal(compactUnit.stdout.includes("\n  "), false, "--compact must emit single-line JSON");
  const parsed = JSON.parse(compactUnit.stdout) as { project: Record<string, unknown>; unit: Record<string, unknown>; tasks: Array<Record<string, unknown>> };
  assert.equal("tasks" in parsed.project, false);
  assert.equal("task_definitions" in parsed.unit, false);
  assert.equal(parsed.tasks[0]?.times_assessed, 2);
  assert.equal("grade_label" in parsed.tasks[0]!, false);
  assert.equal(parsed.tasks[0]?.due_date, "2026-08-01");
  assert.equal(parsed.tasks[0]?.deadline, "2026-08-01");

  const outline = await executeCli(["tasks", "read", "7", "1.1", "--outline"], dependencies(app, { version: "1.0.0" }));
  assert.equal(outline.exitCode, 0, outline.stderr);
  assert.deepEqual(calls.at(-1), { name: "taskRead", args: [7, "1.1", { outline: true }] });

  const sliced = await executeCli(["tasks", "read", "7", "1.1", "--section", "Grading", "--pages", "1-2"], dependencies(app, { version: "1.0.0" }));
  assert.equal(sliced.exitCode, 0, sliced.stderr);
  assert.deepEqual(calls.at(-1), { name: "taskRead", args: [7, "1.1", { section: "Grading", pages: "1-2" }] });

  calls.length = 0;
  const conflicting = await executeCli(["tasks", "read", "7", "1.1", "--outline", "--section", "Grading"], dependencies(app, { version: "1.0.0" }));
  assert.equal(conflicting.exitCode, 2);
  assert.equal(calls.length, 0, "conflicting --outline and --section must fail before calling application");
}
