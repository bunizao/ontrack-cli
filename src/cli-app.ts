import {
  CliError as ContractError,
  commandsJson,
  createProgram,
  banner,
  createTheme,
  createUi,
  examples,
  helpSection,
  insertDefaultVerb,
  isInformationalExit,
  isMutating,
  mutating,
  parseWithPrompts,
  render,
  reportError,
  resolveFormat,
  writeAgentFiles,
  SHARED_NOUNS,
  type ArgumentFiller,
  type NounSpec,
  type OutputFormat,
  type Ui,
} from "@bunizao/cli-kit";

import type { ChatSendConfirmation } from "./application-core.js";
import { CliError } from "./errors.js";
import type { TaskReadSliceOptions } from "./markdown-slice.js";
import { assertSupportedRuntime } from "./runtime.js";
import { compactCliValue } from "./serialize.js";
import { submissionType, submissionTypes, type TaskSubmissionOptions, type TaskSubmissionPlan } from "./submission.js";
import { STATUS_TONES, writableTaskState, writableTaskStates, type WritableTaskState } from "./status.js";
import { ONTRACK_TAGLINE, ONTRACK_WORDMARK } from "./wordmark.js";
import type { LoginMode } from "./auth.js";

export type { ChatSendConfirmation } from "./application-core.js";

export interface CliApplication {
  resolveProject(reference: string, options?: { readonly live?: boolean }): Promise<number>;
  user(): Promise<unknown>;
  authCheck(): Promise<unknown>;
  projects(options: { readonly includeInactive: boolean; readonly live?: boolean }): Promise<unknown>;
  project(projectId: number): Promise<unknown>;
  tasks(projectId: number, options: { readonly statuses: readonly string[]; readonly live?: boolean }): Promise<unknown>;
  taskShow(projectId: number, task: string): Promise<unknown>;
  resourcesDownload(projectId: number, options: DownloadOptions): Promise<unknown>;
  taskSheetDownload(projectId: number, task: string, options: DownloadOptions): Promise<unknown>;
  taskResourcesDownload(projectId: number, task: string, options: DownloadOptions): Promise<unknown>;
  taskRead(projectId: number, task: string, options?: TaskReadSliceOptions): Promise<unknown>;
  taskState(projectId: number, task: string, state: WritableTaskState): Promise<unknown>;
  prepareTaskSubmission(projectId: number, task: string, options: TaskSubmissionOptions): Promise<TaskSubmissionPlan>;
  submitTask(plan: TaskSubmissionPlan): Promise<unknown>;
  chats(projectId: number, options: { readonly task?: string }): Promise<unknown>;
  chatMarkRead(projectId: number, task: string): Promise<unknown>;
  prepareChatSend(projectId: number, task: string, message: string): Promise<ChatSendConfirmation>;
  chatSend(plan: ChatSendConfirmation): Promise<unknown>;
  roles(options: { readonly showAll: boolean }): Promise<unknown>;
}

interface DownloadOptions {
  readonly output?: string;
  readonly force?: boolean;
}

export interface CliExecution {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly output?: string;
}

interface Dependencies {
  readonly application: () => Promise<CliApplication>;
  readonly authLogin?: (mode?: LoginMode, username?: string) => Promise<unknown>;
  readonly authLogout?: () => Promise<unknown>;
  readonly authLocalStatus?: () => Promise<unknown>;
  readonly authRenew?: () => Promise<unknown>;
  readonly doctor?: (live: boolean, cookies: boolean) => Promise<unknown>;
  readonly mcpDeploy?: () => Promise<unknown>;
  readonly mcpStatus?: () => Promise<unknown>;
  readonly mcpPair?: () => Promise<unknown>;
  readonly version: string;
  readonly sensitiveValues?: readonly string[];
  readonly onDiagnostic?: (message: string) => void;
  readonly confirmChatSend?: (details: ChatSendConfirmation) => Promise<boolean>;
  readonly confirmTaskSubmit?: (plan: TaskSubmissionPlan) => Promise<boolean>;
  readonly confirmMutation?: (summary: string) => Promise<boolean>;
  readonly interactive?: boolean;
  /** Prompts for what a person left out; omitted means never prompt. */
  readonly ui?: Ui;
  readonly stdoutIsTty?: boolean;
  /** Whether stdout takes colour; the entrypoint decides from the stream and the environment. Omitted means plain. */
  readonly stdoutColor?: boolean;
  /** Terminal width tables have to fit into. Omitted means unlimited. */
  readonly stdoutColumns?: number;
  readonly runtime?: { readonly nodeVersion: string; readonly bunVersion?: string };
  /** Receives each program the run builds; tests use it to check the command tree itself. */
  readonly onProgram?: (program: ReturnType<typeof createProgram>) => void;
}

/**
 * What a person wants to see per row. Every field stays in --json; a table that
 * carries two dozen columns has to shave them all down to nothing to fit a
 * terminal, so the human format picks the few that identify the row.
 */
const TABLE_COLUMNS: Readonly<Record<string, readonly [string, string][]>> = {
  "courses list": [["id", "project"], ["unit.code", "code"], ["unit.name", "name"], ["target_grade", "target"]],
  "tasks list": [["abbreviation", "task"], ["name", "name"], ["status_label", "status"], ["deadline", "due"], ["grade_label", "grade"]],
  "roles list": [["id", "id"], ["role", "role"], ["unit.code", "code"], ["unit.name", "name"]],
  "chats list": [["id", "id"], ["abbreviation", "task"], ["name", "name"], ["status_label", "status"]],
};

/** The URL is long and fixed; a person checking the Worker wants to know when it renews. */
const MCP_STATUS_COLUMNS: readonly [string, string][] = [
  ["session.username", "user"], ["session.refresh_expires_at", "refresh until"],
  ["session.next_alarm_at", "renews at"], ["session.okta_blocked", "okta blocked"],
];

function commandPath(command: { name(): string; parent?: unknown }): string {
  const names: string[] = [];
  for (let current = command; current?.parent; current = current.parent as typeof command) {
    names.unshift(current.name());
  }
  return names.join(" ");
}


interface InvocationResult {
  readonly value?: unknown;
  readonly markdown?: string;
  readonly diagnostic?: string;
  readonly dryRun?: string;
  /** Table columns for a command whose rows differ by argument; beats TABLE_COLUMNS. */
  readonly columns?: readonly [string, string][];
  /** Overrides the success exit code; the output is still printed. */
  readonly exitCode?: number;
  /** Emits compact single-line JSON when format is json. */
  readonly compactJson?: boolean;
}

interface GlobalOptions {
  readonly color?: boolean;
  readonly json?: boolean;
  readonly yaml?: boolean;
  readonly table?: boolean;
  readonly fields?: string;
  readonly output?: string;
  readonly yes?: boolean;
  readonly dryRun?: boolean;
  readonly compact?: boolean;
}

const taskNounSpec: NounSpec = {
  name: "tasks",
  verbs: ["list", "show", "read", "get", "set", "submit"],
  valueFlags: ["--status", "--section", "--pages"],
  defaultByArity: { 0: "list", 1: "list", 2: "show" },
};

export const nounSpecs: readonly NounSpec[] = [
  SHARED_NOUNS.courses,
  taskNounSpec,
  { name: "chats", verbs: ["list", "read", "send", "mark-read"], defaultByArity: { 0: "list", 1: "list", 2: "read" } },
  { name: "roles", verbs: ["list"], defaultByArity: { 0: "list" } },
];

// The same two positionals recur across the tree; described once, they show in help,
// in the usage hint an agent gets, and as the prompt a person sees when one is missing.
const ARGUMENT_DESCRIPTIONS: Readonly<Record<string, string>> = {
  unit: "Unit code, name or project id",
  task: "Task abbreviation, such as 1.1",
};

function describeArguments(command: ReturnType<typeof createProgram>): void {
  for (const argument of command.registeredArguments) {
    if (!argument.description) argument.description = ARGUMENT_DESCRIPTIONS[argument.name()] ?? "";
  }
  for (const child of command.commands) describeArguments(child);
}

// Grouped the way `gh` does: what a person reaches for daily, then the rest, then what only an agent runs.
const HELP_SECTIONS: Readonly<Record<string, readonly string[]>> = {
  "Core commands": ["courses", "tasks", "chats"],
  "Additional commands": ["user", "roles", "auth", "doctor", "mcp"],
  "Agent commands": ["commands", "skills"],
};

type ProjectResolver = (
  value: string,
  appProvider?: () => Promise<CliApplication>,
  options?: { readonly live?: boolean },
) => Promise<number>;

// A person who typed `ontrack tasks` is shown their units, then the unit's tasks.
function argumentFillers(
  application: () => Promise<CliApplication>,
  ui: Ui,
  resolveUnit: ProjectResolver,
): Record<string, ArgumentFiller> {
  return {
    unit: async ({ command }) => {
      const live = isMutating(command);
      const projects = await (await application()).projects({
        includeInactive: false,
        ...(live ? { live: true } : {}),
      }) as readonly { id: number; unit: { code: string; name: string } }[];
      return ui.select("Which unit?", projects.map((project) => ({ value: String(project.id), label: project.unit.name, hint: project.unit.code })));
    },
    task: async ({ command, provided }) => {
      const live = isMutating(command);
      const projectId = await resolveUnit(provided.unit ?? "", application, live ? { live: true } : undefined);
      const tasks = await (await application()).tasks(projectId, {
        statuses: [],
        ...(live ? { live: true } : {}),
      }) as readonly { abbreviation: string; name: string; status_label: string }[];
      return ui.select("Which task?", tasks.map((task) => ({ value: task.abbreviation, label: `${task.abbreviation} ${task.name}`, hint: task.status_label })));
    },
  };
}

const secretKeys = new Set([
  "authentication_token", "auth_token", "access_token", "refresh_token",
  "authenticationToken", "authToken", "accessToken", "refreshToken",
]);

// Every single-value and variadic option across global and subcommand parsers so argv pre-scans
// never mistake an option value (e.g. `--message -hello` or `--message -yo`) for a flag.
const SINGLE_VALUE_FLAGS = new Set([
  "--fields", "-o", "--output",
  "--username", "--dest", "--type", "--comment", "--message",
  "--section", "--pages",
]);
const VARIADIC_VALUE_FLAGS = new Set(["--status", "--file"]);

function isShortOutputValueFlag(token: string): boolean {
  // Only recognize valid global short-flag clusters composed of `-y` plus trailing `-o` (never `-hello`).
  return /^-[y]*o$/u.test(token);
}

function hasShortHelpOrVersion(token: string): boolean {
  // Only recognize valid global short-flag clusters containing `-h` or `-V` before any `-o` value.
  return /^-[yhV]*[hV][yhV]*(?:o.*)?$/u.test(token);
}

function expandCombinedOutputFlag(argv: readonly string[]): readonly string[] {
  let expanded: string[] | undefined;
  let expectValue = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (expectValue) {
      if (expanded) expanded.push(token);
      expectValue = false;
      continue;
    }
    if (token === "--") {
      if (expanded) expanded.push(...argv.slice(index));
      break;
    }
    if (SINGLE_VALUE_FLAGS.has(token) || VARIADIC_VALUE_FLAGS.has(token)) {
      if (expanded) expanded.push(token);
      expectValue = true;
      continue;
    }
    if (token.length > 2 && isShortOutputValueFlag(token)) {
      expanded ??= argv.slice(0, index);
      expanded.push(token.slice(0, -1), "-o");
      expectValue = true;
    } else if (expanded) {
      expanded.push(token);
    }
  }
  return expanded ?? argv;
}

function normalizedArgv(argv: readonly string[]): string[] {
  const expanded = expandCombinedOutputFlag(argv);
  const result = insertDefaultVerb(expanded, nounSpecs);
  if (result.length !== expanded.length + 1) return result;
  const nounIndex = result.findIndex((token, index) => token === "tasks" && result[index + 1] === "show");
  if (nounIndex === -1) return result;
  const commandArguments = result.slice(nounIndex + 2);
  const terminator = commandArguments.indexOf("--");
  const options = terminator === -1 ? commandArguments : commandArguments.slice(0, terminator);
  if (options.includes("--status")) {
    result[nounIndex + 1] = "list";
  }
  return result;
}

function isEmptyPlainObject(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  for (const key in value) {
    if (Object.hasOwn(value, key)) return false;
  }
  return true;
}

function sanitized(value: unknown): unknown {
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      const safe = sanitized(item);
      if (copy) {
        copy.push(safe);
      } else if (safe !== item) {
        copy = value.slice(0, index);
        copy.push(safe);
      }
    }
    return copy ?? value;
  }
  if (typeof value !== "object" || value === null) return value;
  const source = value as Record<string, unknown>;
  let copy: Record<string, unknown> | undefined;
  for (const key in source) {
    if (!Object.hasOwn(source, key)) continue;
    const item = source[key];
    if (secretKeys.has(key)) {
      copy ??= copyKeysBefore(source, key);
      continue;
    }
    const safe = sanitized(item);
    if (isEmptyPlainObject(safe)) {
      copy ??= copyKeysBefore(source, key);
      continue;
    }
    if (copy) {
      copy[key] = safe;
    } else if (safe !== item) {
      copy = copyKeysBefore(source, key);
      copy[key] = safe;
    }
  }
  return copy ?? value;
}

function copyKeysBefore(source: Record<string, unknown>, stopKey: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key in source) {
    if (key === stopKey) break;
    if (Object.hasOwn(source, key)) result[key] = source[key];
  }
  return result;
}

async function withSpinner<T>(ui: Ui, message: string, run: () => Promise<T>): Promise<T> {
  if (!ui.interactive) return run();
  const spinner = ui.spinner();
  spinner.start(message);
  try {
    return await run();
  } finally {
    spinner.clear();
  }
}

async function preflightDestination(options: DownloadOptions): Promise<void> {
  if (!options.output || options.force) return;
  const { assertOutputAvailable } = await import("./resources.js");
  await assertOutputAvailable(options.output);
}

function redact(text: string, values: readonly string[]): string {
  return values.reduce((current, value) => value ? current.split(value).join("[REDACTED]") : current, text);
}

function positiveId(value: string): number {
  if (!/^\d+$/u.test(value)) throw new CliError("usage", "unit must be a project ID or unit code");
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new CliError("usage", "project ID must be a positive safe integer");
  return id;
}

// A unit reference is a project ID or anything the site's unit list can match
// (code or name). No code format is assumed here; resolution compares against
// the enrolled units.
async function resolvedProjectId(
  value: string,
  application: () => Promise<CliApplication>,
  options?: { readonly live?: boolean },
): Promise<number> {
  const reference = value.trim();
  if (/^\d+$/u.test(reference)) return positiveId(reference);
  if (reference) {
    const app = await application();
    return options ? app.resolveProject(reference, options) : app.resolveProject(reference);
  }
  throw new CliError("usage", "unit must be a project ID or a unit code or name as shown by `ontrack units`");
}

function nonEmpty(value: string, label: string): string {
  const result = value.trim();
  if (!result) throw new CliError("usage", `${label} must not be empty`);
  return result;
}

function downloadOptions(options: { readonly dest?: string; readonly force?: boolean }): DownloadOptions {
  const dest = options.dest === undefined ? undefined : nonEmpty(options.dest, "destination path");
  return { ...(dest ? { output: dest } : {}), ...(options.force ? { force: true } : {}) };
}

function selectedFormat(argv: readonly string[], isTty: boolean): OutputFormat {
  let json = false;
  let yaml = false;
  let table = false;
  let expectValue = false;
  for (const token of argv) {
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (token === "--") break;
    if (SINGLE_VALUE_FLAGS.has(token) || VARIADIC_VALUE_FLAGS.has(token) || isShortOutputValueFlag(token)) {
      expectValue = true;
      continue;
    }
    if (token === "--json") json = true;
    else if (token === "--yaml") yaml = true;
    else if (token === "--table") table = true;
  }
  return resolveFormat({ json, yaml, table }, isTty);
}

function sharedError(error: unknown): unknown {
  if (!(error instanceof CliError)) return error;
  const code = error.category === "cancellation" ? "cancelled"
    : error.category === "upstream_contract" || error.category === "upstream_api" ? "upstream"
      : error.category;
  return new ContractError(code, error.message, error.hint);
}

async function requireConfirmation(
  summary: string,
  options: GlobalOptions,
  dependencies: Dependencies,
  specific?: () => Promise<boolean>,
): Promise<InvocationResult | undefined> {
  if (options.dryRun) return { dryRun: summary };
  if (options.yes) return undefined;
  if (dependencies.interactive === false || (!specific && !dependencies.confirmMutation)) {
    throw new CliError("usage", "Mutation requires --yes when stdin is not interactive.");
  }
  const confirmed = specific ? await specific() : await dependencies.confirmMutation!(summary);
  if (!confirmed) throw new CliError("cancellation", "Mutation cancelled.");
  return undefined;
}

// A failed check still prints the full report; the exit code is what a script acts on.
function doctorFailed(report: unknown): boolean {
  const { site, auth, live_session: live } = (report ?? {}) as Record<string, Record<string, unknown> | undefined>;
  return site?.reachable === false || Boolean(auth?.error) || live?.authenticated === false;
}

function fields(options: GlobalOptions): readonly string[] | undefined {
  if (options.fields === undefined) return undefined;
  const values = options.fields.split(",").map((field) => field.trim()).filter(Boolean);
  if (values.length === 0) throw new CliError("usage", "--fields requires at least one field");
  return values;
}

const DISPATCH_GROUPS = new Set(["user", "auth", "doctor", "courses", "tasks", "chats", "roles", "mcp"]);

interface DispatchTarget {
  readonly group: string;
  readonly verb?: string;
}

function resolveDispatchTarget(args: readonly string[]): DispatchTarget | undefined {
  if (args.length === 0) return undefined;
  let group: string | undefined;
  let verb: string | undefined;
  let expectValue = false;
  let inVariadic = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (token === "--") break;
    if (inVariadic) {
      if (!token.startsWith("-") || token === "-") continue;
      inVariadic = false;
    }
    if (token === "-h" || token === "--help" || token === "-V" || token === "--version" || hasShortHelpOrVersion(token)) return undefined;
    if (token.startsWith("-")) {
      if (SINGLE_VALUE_FLAGS.has(token) || isShortOutputValueFlag(token)) {
        expectValue = true;
      } else if (VARIADIC_VALUE_FLAGS.has(token)) {
        expectValue = true;
        inVariadic = true;
      }
      continue;
    }
    if (!group) {
      if (token === "help" || token === "commands" || token === "skills") return undefined;
      const canonical = token === "units" || token === "projects" ? "courses" : token;
      if (!DISPATCH_GROUPS.has(canonical)) return undefined;
      group = canonical;
    } else if (!verb) {
      verb = token;
    }
  }
  return group ? { group, ...(verb ? { verb } : {}) } : undefined;
}

export async function executeCli(argv: readonly string[], dependencies: Dependencies): Promise<CliExecution> {
  const sensitiveValues = dependencies.sensitiveValues ?? [];
  let stdout = "";
  let stderr = "";
  let result: InvocationResult | undefined;
  let format: OutputFormat;
  let ranCommand = "";
  try {
    if (dependencies.runtime) assertSupportedRuntime(dependencies.runtime.nodeVersion, dependencies.runtime.bunVersion);
    format = selectedFormat(argv, dependencies.stdoutIsTty ?? false);
  } catch (error) {
    const reported = reportError(sharedError(error), "table");
    return { exitCode: reported.exitCode, stdout: "", stderr: redact(reported.text, sensitiveValues) };
  }

  const args = normalizedArgv(argv);
  const dispatchTarget = dependencies.onProgram ? undefined : resolveDispatchTarget(args);

  const application = dependencies.application;
  const pinnedProjects = new Map<string, number>();
  const resolveUnit: ProjectResolver = async (value, appProvider = application, options) => {
    const normalized = value.trim().toLowerCase();
    const key = normalized ? `${options?.live ? "live:" : ""}${normalized}` : "";
    if (key && pinnedProjects.has(key)) return pinnedProjects.get(key)!;
    const projectId = await resolvedProjectId(value, appProvider, options);
    if (key) pinnedProjects.set(key, projectId);
    return projectId;
  };
  const ui = dependencies.ui ?? createUi({ input: process.stdin, output: process.stderr, interactive: false });
  const setResult = (value: InvocationResult): void => { result = value; };
  let current: ReturnType<typeof createProgram> | undefined;
  const globalOptions = (): GlobalOptions => (current ?? build()).opts<GlobalOptions>();

  const registerUser = (program: ReturnType<typeof createProgram>): void => {
    program.command("user").description("Show the signed-in user").action(async () => {
      setResult({ value: await (await application()).user() });
    });
  };

  const registerAuth = (program: ReturnType<typeof createProgram>, onlyVerb?: string): void => {
    const auth = program.command("auth").description("Manage authentication");
    const known = new Set(["login", "status", "keepalive", "renew", "logout"]);
    const verb = onlyVerb && known.has(onlyVerb) ? onlyVerb : undefined;
    if (!verb || verb === "login") {
      auth.command("login").description("Sign in through OnTrack")
        .option("--browser", "Sign in in a browser owned by the CLI")
        .option("--reuse-browser", "Reuse cookies from your existing browser, or sign in manually")
        .option("--paste", "Read renewal cookies, a cURL command, or a sign-in response securely")
        .option("--manual", "Sign in using the manual DevTools snippet")
        .option("--okta", "Sign in through Okta with the credentials okta-auth holds; renews by itself")
        .option("--username <username>", "Username for a bare refresh cookie with --paste")
        .action(async (options: { browser?: boolean; reuseBrowser?: boolean; paste?: boolean; manual?: boolean; okta?: boolean; username?: string }) => {
          if (!dependencies.authLogin) throw new CliError("config", "Interactive login is unavailable.");
          if ([options.browser, options.reuseBrowser, options.paste, options.manual, options.okta].filter(Boolean).length > 1) {
            throw new CliError("usage", "Choose one of --browser, --reuse-browser, --paste, --manual, or --okta.");
          }
          if (options.username !== undefined && !options.paste) throw new CliError("usage", "--username requires --paste.");
          const mode = options.browser ? "browser" : options.reuseBrowser ? "reuse" : options.paste ? "paste" : options.manual ? "manual" : options.okta ? "okta" : undefined;
          setResult({ value: await dependencies.authLogin(mode, options.username === undefined ? undefined : nonEmpty(options.username, "username")) });
        });
    }
    if (!verb || verb === "status") {
      auth.command("status").description("Validate current credentials").option("--local", "Inspect cache and renewal state without network requests").action(async (options: { local?: boolean }) => {
        if (options.local) {
          if (!dependencies.authLocalStatus) throw new CliError("config", "Local authentication status is unavailable.");
          return setResult({ value: await dependencies.authLocalStatus() });
        }
        setResult({ value: await (await application()).authCheck() });
      });
    }
    if (!verb || verb === "keepalive" || verb === "renew") {
      // cli-kit's auth contract names this action "keepalive"; "renew" is the spelling the docs lead with.
      auth.command("keepalive").alias("renew").description("Renew and verify the session once without an interactive sign-in").action(async () => {
        if (!dependencies.authRenew) throw new CliError("config", "Session renewal is unavailable.");
        setResult({ value: await dependencies.authRenew() });
      });
    }
    if (!verb || verb === "logout") {
      auth.command("logout").description("Remove the cached session").action(async () => {
        if (!dependencies.authLogout) throw new CliError("config", "Logout is unavailable.");
        setResult({ value: await dependencies.authLogout() });
      });
    }
  };

  const registerDoctor = (program: ReturnType<typeof createProgram>): void => {
    program.command("doctor").description("Diagnose authentication, cache, browser, and site discovery")
      .option("--live", "Also verify a protected OnTrack endpoint")
      .option("--cookies", "Also probe existing browser cookies and report access problems")
      .action(async (options: { live?: boolean; cookies?: boolean }) => {
        if (!dependencies.doctor) throw new CliError("config", "Authentication diagnostics are unavailable.");
        const report = await withSpinner(ui, "Running OnTrack diagnostics...", () =>
          dependencies.doctor!(options.live === true, options.cookies === true));
        setResult({ value: report, ...(doctorFailed(report) ? { exitCode: 3 } : {}) });
      });
  };

  const registerCourses = (program: ReturnType<typeof createProgram>, onlyVerb?: string): void => {
    const courses = program.command(SHARED_NOUNS.courses.name).aliases([...SHARED_NOUNS.courses.aliases]).description("Enrolled units");
    const known = new Set(["list", "show", "get"]);
    const verb = onlyVerb && known.has(onlyVerb) ? onlyVerb : undefined;
    if (!verb || verb === "list") {
      courses.command("list").description("List units").option("--include-inactive", "Include past units").action(async (options) => {
        setResult({ value: await (await application()).projects({ includeInactive: options.includeInactive === true }) });
      });
    }
    if (!verb || verb === "show") {
      courses.command("show <unit>").description("Show one unit").action(async (unit) => {
        setResult({ value: await (await application()).project(await resolveUnit(unit)) });
      });
    }
    if (!verb || verb === "get") {
      courses.command("get <unit>").description("Download unit resources")
        .option("--dest <path>", "Destination ZIP")
        .option("--force", "Replace an existing destination")
        .action(async (unit, options) => {
          const dl = downloadOptions(options);
          await preflightDestination(dl);
          if (!unit.trim()) throw new CliError("usage", "unit must be a project ID or a unit code or name as shown by `ontrack units`");
          const app = await application();
          setResult({
            value: await withSpinner(ui, "Downloading unit resources...", async () =>
              app.resourcesDownload(await resolveUnit(unit, () => Promise.resolve(app)), dl)),
          });
        });
    }
  };

  const registerTasks = (program: ReturnType<typeof createProgram>, onlyVerb?: string): void => {
    const tasks = program.command("tasks").description("Tasks in a unit: list, read, submit, set state");
    const known = new Set(["list", "show", "read", "get", "set", "submit"]);
    const verb = onlyVerb && known.has(onlyVerb) ? onlyVerb : undefined;
    if (!verb || verb === "list") {
      tasks.command("list <unit>").description("List tasks")
        .option("--status <status...>", "Filter by raw task status")
        .action(async (unit, options) => {
          setResult({ value: await (await application()).tasks(await resolveUnit(unit), { statuses: options.status ?? [] }) });
        });
    }
    if (!verb || verb === "show") {
      tasks.command("show <unit> <task>").description("Show one task").action(async (unit, task) => {
        const reference = nonEmpty(task, "task");
        setResult({ value: await (await application()).taskShow(await resolveUnit(unit), reference) });
      });
    }
    if (!verb || verb === "read") {
      tasks.command("read <unit> <task>").description("Print a task sheet as Markdown")
        .option("--outline", "Print section headings and sizes only")
        .option("--section <query>", "Print only matching section(s)")
        .option("--pages <range>", "Print only a page number or range (e.g. 1-3)")
        .action(async (unit, task, options: { outline?: boolean; section?: string; pages?: string }) => {
          const reference = nonEmpty(task, "task");
          const section = options.section === undefined ? undefined : nonEmpty(options.section, "section");
          const pages = options.pages === undefined ? undefined : nonEmpty(options.pages, "pages");
          if (options.outline && (section || pages)) {
            throw new CliError("usage", "--outline cannot be combined with --section or --pages.");
          }
          if (!unit.trim()) throw new CliError("usage", "unit must be a project ID or a unit code or name as shown by `ontrack units`");
          const sliceOptions: TaskReadSliceOptions | undefined = options.outline || section || pages
            ? {
              ...(options.outline ? { outline: true } : {}),
              ...(section ? { section } : {}),
              ...(pages ? { pages } : {}),
            }
            : undefined;
          const app = await application();
          const value = await withSpinner(ui, `Reading task sheet ${reference}...`, async () =>
            app.taskRead(await resolveUnit(unit, () => Promise.resolve(app)), reference, sliceOptions));
          const markdown = typeof value === "object" && value !== null && "markdown" in value
            ? String((value as { readonly markdown: unknown }).markdown)
            : String(value);
          setResult({ markdown });
        });
    }
    if (!verb || verb === "get") {
      tasks.command("get <unit> <task>").description("Download a task sheet or resources")
        .option("--resources", "Download linked task resources")
        .option("--dest <path>", "Destination path")
        .option("--force", "Replace an existing destination")
        .action(async (unit, task, options) => {
          const reference = nonEmpty(task, "task");
          const dl = downloadOptions(options);
          await preflightDestination(dl);
          if (!unit.trim()) throw new CliError("usage", "unit must be a project ID or a unit code or name as shown by `ontrack units`");
          const app = await application();
          const label = options.resources ? `Downloading task ${reference} resources...` : `Downloading task ${reference} sheet...`;
          const value = await withSpinner(ui, label, async () => {
            const projectId = await resolveUnit(unit, () => Promise.resolve(app));
            return options.resources
              ? app.taskResourcesDownload(projectId, reference, dl)
              : app.taskSheetDownload(projectId, reference, dl);
          });
          setResult({ value });
        });
    }
    if (!verb || verb === "set") {
      const setTask = tasks.command("set <unit> <task>").description("Change task workflow state")
        .addArgument(tasks.createArgument("<state>", "Workflow state").choices(writableTaskStates));
      mutating(setTask.action(async (unit, task, state) => {
        const reference = nonEmpty(task, "task");
        const parsedState = writableTaskState(state);
        const summary = `Set task ${task} in ${unit} to ${parsedState}.`;
        const confirmation = await requireConfirmation(summary, globalOptions(), dependencies);
        if (confirmation) return setResult(confirmation);
        setResult({ value: await (await application()).taskState(await resolveUnit(unit, application, { live: true }), reference, parsedState) });
      }));
    }
    if (!verb || verb === "submit") {
      mutating(tasks.command("submit <unit> <task>").description("Submit task files")
        .requiredOption("--file <path...>", "Files in upload-requirement order")
        .addOption(tasks.createOption("--type <type>", "Submission type").choices(submissionTypes).default("ready_for_feedback"))
        .option("--comment <text>", "Submission comment")
        .option("--accept-tii-eula", "Accept the Turnitin EULA")
        .action(async (unit, task, options) => {
          const reference = nonEmpty(task, "task");
          const files = (options.file as string[]).map((file) => nonEmpty(file, "file path"));
          const type = submissionType(nonEmpty(options.type, "submission type"));
          const comment = options.comment === undefined ? undefined : nonEmpty(options.comment, "submission comment");
          if (comment && Array.from(comment).length > 4_095) throw new CliError("usage", "submission comment must not exceed 4095 characters");
          const summary = `Submit ${files.length} file(s) for task ${task} in ${unit} as ${type}.`;
          if (globalOptions().dryRun) return setResult({ dryRun: summary });
          if (!globalOptions().yes && dependencies.interactive === false) throw new CliError("usage", "Mutation requires --yes when stdin is not interactive.");
          if (!unit.trim()) throw new CliError("usage", "unit must be a project ID or a unit code or name as shown by `ontrack units`");
          const app = await application();
          const base = { files, type, acceptTiiEula: options.acceptTiiEula === true };
          const plan = await withSpinner(ui, `Preparing submission for task ${reference}...`, async () => {
            const projectId = await resolveUnit(unit, () => Promise.resolve(app), { live: true });
            return app.prepareTaskSubmission(projectId, reference, comment ? { ...base, comment } : base);
          });
          const confirmation = await requireConfirmation(summary, globalOptions(), dependencies, dependencies.confirmTaskSubmit ? () => dependencies.confirmTaskSubmit!(plan) : undefined);
          if (confirmation) return setResult(confirmation);
          setResult({ value: await withSpinner(ui, `Submitting task ${reference}...`, () => app.submitTask(plan)) });
        }));
    }
  };

  const registerChats = (program: ReturnType<typeof createProgram>, onlyVerb?: string): void => {
    const chats = program.command("chats").description("Read and send task chat messages");
    const known = new Set(["list", "read", "mark-read", "send"]);
    const verb = onlyVerb && known.has(onlyVerb) ? onlyVerb : undefined;
    if (!verb || verb === "list") {
      chats.command("list <unit>").description("List unread chat counts").action(async (unit) => {
        setResult({ value: await (await application()).chats(await resolveUnit(unit), {}) });
      });
    }
    if (!verb || verb === "read") {
      mutating(chats.command("read <unit> <task>").description("Read task chat history and mark comments read").action(async (unit, task) => {
        const reference = nonEmpty(task, "task");
        const summary = `Read chat history for task ${task} in ${unit}; OnTrack will mark non-discussion comments read.`;
        if (globalOptions().dryRun) return setResult({ dryRun: summary });
        if (!globalOptions().yes) {
          throw new CliError(
            "usage",
            "Reading OnTrack chat history marks non-discussion comments read.",
            undefined,
            "Re-run with --yes after acknowledging this side effect.",
          );
        }
        const diagnostic = "warning: Reading OnTrack chat history marks non-discussion comments read.\n";
        dependencies.onDiagnostic?.(diagnostic);
        setResult({
          value: await (await application()).chats(await resolveUnit(unit, application, { live: true }), { task: reference }),
          ...(!dependencies.onDiagnostic ? { diagnostic } : {}),
        });
      }));
    }
    if (!verb || verb === "mark-read") {
      mutating(chats.command("mark-read <unit> <task>").description("Mark task chat comments read").action(async (unit, task) => {
        const reference = nonEmpty(task, "task");
        const summary = `Mark chat comments read for task ${task} in ${unit}.`;
        const confirmation = await requireConfirmation(summary, globalOptions(), dependencies);
        if (confirmation) return setResult(confirmation);
        setResult({ value: await (await application()).chatMarkRead(await resolveUnit(unit, application, { live: true }), reference) });
      }));
    }
    if (!verb || verb === "send") {
      mutating(chats.command("send <unit> <task>").description("Send a task chat message")
        .requiredOption("--message <text>", "Exact message to send")
        .action(async (unit, task, options) => {
          const reference = nonEmpty(task, "task");
          const message = nonEmpty(options.message, "chat message");
          if (Array.from(message).length > 4_095) throw new CliError("usage", "chat message must not exceed 4095 characters");
          const summary = `Send a chat message to task ${task} in ${unit}: ${JSON.stringify(message)}`;
          if (globalOptions().dryRun) return setResult({ dryRun: summary });
          if (!globalOptions().yes && dependencies.interactive === false) throw new CliError("usage", "Mutation requires --yes when stdin is not interactive.");
          const plan = await (await application()).prepareChatSend(await resolveUnit(unit, application, { live: true }), reference, message);
          const confirmation = await requireConfirmation(summary, globalOptions(), dependencies, dependencies.confirmChatSend ? () => dependencies.confirmChatSend!(plan) : undefined);
          if (confirmation) return setResult(confirmation);
          setResult({ value: await (await application()).chatSend(plan) });
        }));
    }
  };

  const registerRoles = (program: ReturnType<typeof createProgram>): void => {
    const roles = program.command("roles").description("Teaching roles you hold");
    roles.command("list").description("List teaching roles").option("--all", "Include inactive roles").action(async (options) => {
      setResult({ value: await (await application()).roles({ showAll: options.all === true }) });
    });
  };

  const registerMcp = (program: ReturnType<typeof createProgram>): void => {
    // One command with an action argument: cli-kit's verb vocabulary has no "deploy".
    program.command("mcp").description("Run a remote MCP server on your Cloudflare account; it renews the session through Okta")
      .argument("<action>", "deploy (or update) the Worker; pair: a one-time code for connecting a client; status: how its OnTrack session renews")
      .action(async (action: string) => {
        const actions: Record<string, (() => Promise<unknown>) | undefined> = {
          deploy: dependencies.mcpDeploy, pair: dependencies.mcpPair, status: dependencies.mcpStatus,
        };
        if (!Object.hasOwn(actions, action)) throw new CliError("usage", `Unknown mcp action ${JSON.stringify(action)}; use deploy, pair or status.`);
        const run = actions[action];
        if (!run) throw new CliError("config", "The remote MCP commands are unavailable.");
        setResult({ value: await run(), ...(action === "status" ? { columns: MCP_STATUS_COLUMNS } : {}) });
      });
  };

  const registerAgentCommands = (program: ReturnType<typeof createProgram>): void => {
    program.command("commands").description("Describe the complete command tree").action(() => {
      setResult({ value: commandsJson(program), compactJson: true });
    });
    const skills = program.command("skills").description("Generate the agent skill");
    skills.command("generate").description("Write the skill folder and plugin files into the current directory").action(async () => {
      const { skillFiles } = await import("./skill.js");
      const written = writeAgentFiles(process.cwd(), skillFiles(commandsJson(program), dependencies.version));
      setResult({ markdown: written.length ? written.map((path) => `Wrote ${path}`).join("\n") : "Agent files are up to date." });
    });
  };

  // Commander programs parse once, so a prompt round rebuilds the tree from scratch.
  const build = (): ReturnType<typeof createProgram> => {
    const program = createProgram({
      name: "ontrack",
      version: dependencies.version,
      description: ONTRACK_TAGLINE,
    });
    program.option("--fresh", "Bypass local read caches");
    program.option("--compact", "Emit compact JSON without null/false defaults");
    program.configureOutput({
      writeOut: (text) => { stdout += text; },
      writeErr: (text) => { stderr += text; },
      outputError: () => undefined,
    });
    program.hook("preAction", (_program, action) => { ranCommand = commandPath(action); });

    if (dispatchTarget) {
      // Lazy single-command tree construction: skip constructing the other 9 command groups
      // and ~23 unrelated subcommands when dispatching a known non-help command.
      switch (dispatchTarget.group) {
        case "user": registerUser(program); break;
        case "auth": registerAuth(program, dispatchTarget.verb); break;
        case "doctor": registerDoctor(program); break;
        case "courses": registerCourses(program, dispatchTarget.verb); break;
        case "tasks": registerTasks(program, dispatchTarget.verb); break;
        case "chats": registerChats(program, dispatchTarget.verb); break;
        case "roles": registerRoles(program); break;
        case "mcp": registerMcp(program); break;
      }
      describeArguments(program);
      return (current = program);
    }

    banner(program, ONTRACK_WORDMARK);
    registerUser(program);
    registerAuth(program);
    registerDoctor(program);
    registerCourses(program);
    registerTasks(program);
    registerChats(program);
    registerRoles(program);
    registerMcp(program);
    registerAgentCommands(program);
    describeArguments(program);
    for (const [title, names] of Object.entries(HELP_SECTIONS)) {
      // Placed in the order the list names them: that order is the help page.
      for (const name of names) for (const command of program.commands) if (command.name() === name) helpSection(command, title);
    }
    examples(program, [
      "ontrack tasks UNIT  # every task with its status and due date",
      "ontrack tasks read UNIT 1.1  # the task sheet as Markdown",
      "ontrack tasks submit UNIT 1.1 report.pdf",
    ]);
    dependencies.onProgram?.(program);
    return (current = program);
  };

  try {
    if (args.length === 0) {
      build().outputHelp();
    } else {
      await parseWithPrompts(build, args, { ui, fillers: argumentFillers(application, ui, resolveUnit) });
    }
    const options = globalOptions();
    format = resolveFormat(options, dependencies.stdoutIsTty ?? false);
    if (result?.dryRun) stderr += `${result.dryRun}\n`;
    else if (result?.markdown !== undefined) stdout += result.markdown.endsWith("\n") ? result.markdown : `${result.markdown}\n`;
    else if (result && "value" in result) {
      const selectedFields = fields(options);
      // JSON stays indented: the golden corpus pins this CLI's stdout byte for byte
      // against the Python implementation it replaced, formatting included.
      // Colour rides on the table alone: a file, a pipe or --json never carries escape codes.
      const theme = format === "table" && !options.output && dependencies.stdoutColor && options.color !== false ? createTheme(true) : undefined;
      const safeValue = sanitized(result.value);
      const renderedValue = options.compact ? compactCliValue(safeValue, ranCommand) : safeValue;
      const compactJson = format === "json" && (options.compact === true || result.compactJson === true);
      stdout += render(renderedValue, {
        format,
        ...(compactJson ? { pretty: false } : {}),
        ...(selectedFields ? { fields: selectedFields } : {}),
        ...(!selectedFields && (result.columns ?? TABLE_COLUMNS[ranCommand]) ? { columns: result.columns ?? TABLE_COLUMNS[ranCommand] } : {}),
        ...(dependencies.stdoutColumns ? { width: dependencies.stdoutColumns } : {}),
        ...(theme ? { theme, tones: STATUS_TONES } : {}),
      });
    }
    if (result?.diagnostic) stderr += result.diagnostic;
    return {
      exitCode: result?.exitCode ?? 0,
      stdout: redact(stdout, sensitiveValues),
      stderr: redact(stderr, sensitiveValues),
      ...(options.output ? { output: options.output } : {}),
    };
  } catch (error) {
    if (isInformationalExit(error)) {
      return { exitCode: 0, stdout: redact(stdout, sensitiveValues), stderr: "" };
    }
    const reported = reportError(sharedError(error), format);
    return { exitCode: reported.exitCode, stdout: "", stderr: redact(reported.text, sensitiveValues) };
  }
}
