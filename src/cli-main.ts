import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { appendFile, mkdir } from "node:fs/promises";

import { colorEnabled, createTheme, createUi, detectAudience, formatFromArgv, writeOutput, type Theme, type Ui } from "@bunizao/cli-kit";

import type { OnTrackApplication } from "./application.js";
import type { LoginMode } from "./auth.js";
import type { BrowserCookieCandidate, BrowserCookieOptions } from "./browser-cookies.js";
import { executeCli, type ChatSendConfirmation } from "./cli-app.js";
import { configuredBaseUrl, loadConfig, resolveBaseUrl, resolveConfigPaths, resolveCredentialSource, type ConfigPaths, type Environment, type OnTrackConfig } from "./config.js";
import { CliError } from "./errors.js";
import type { AuthMethod } from "./ontrack.js";
import { relaunchForNodeSqlite } from "./runtime.js";
import { STATUS_TONES } from "./status.js";
import type { TaskSubmissionPlan } from "./submission.js";
import { VERSION } from "./version.js";
import { showWordmark } from "./wordmark.js";

interface ConfigContext {
  readonly env: Environment;
  readonly platform: NodeJS.Platform;
  readonly argv: readonly string[];
  paths(): ConfigPaths;
  config(): OnTrackConfig;
  invalidate(): void;
}

function createConfigContext(env: Environment, platform: NodeJS.Platform, argv: readonly string[]): ConfigContext {
  let cachedPaths: ConfigPaths | undefined;
  let cachedConfig: OnTrackConfig | undefined;
  return {
    env,
    platform,
    argv,
    paths() {
      if (!cachedPaths) {
        const cwd = process.cwd();
        cachedPaths = resolveConfigPaths({
          env,
          platform,
          homeDir: homedir(),
          cwd,
          cwdConfigExists: existsSync(join(cwd, "config.yaml")),
        });
      }
      return cachedPaths;
    },
    config() {
      cachedConfig ??= loadConfig(this.paths());
      return cachedConfig;
    },
    invalidate() {
      cachedConfig = undefined;
    },
  };
}

function disableReadCache(ctx: ConfigContext): boolean {
  return ctx.env.ONTRACK_NO_CACHE === "1";
}

function hasFlagBeforeTerminator(argv: readonly string[], flag: string): boolean {
  const terminator = argv.indexOf("--");
  const end = terminator === -1 ? argv.length : terminator;
  for (let index = 0; index < end; index += 1) {
    if (argv[index] === flag) return true;
  }
  return false;
}

async function readBrowserCookies(baseUrl: string, options: BrowserCookieOptions): Promise<BrowserCookieCandidate[]> {
  const { authenticationCookieCandidates } = await import("./browser-cookies.js");
  return authenticationCookieCandidates(baseUrl, options);
}

async function promptForBrowserLogin(message: string, signal: AbortSignal): Promise<void> {
  const ui = createUi({ input: process.stdin, output: process.stderr, signal });
  if (!ui.interactive) throw new CliError("auth", "Interactive browser login requires a terminal.");
  if (!await ui.confirm(message, { initial: true }).catch(rethrowAsOnTrack)) throw new CliError("cancellation", "Sign-in cancelled.");
}

/** Show the plan of a write, then ask. Only a person at a terminal is asked; anyone else needs --yes. */
async function askToContinue(plan: string, unavailableMessage: string, signal: AbortSignal): Promise<boolean> {
  const ui = createUi({ input: process.stdin, output: process.stderr, signal });
  if (!ui.interactive) throw new CliError("usage", unavailableMessage);
  ui.note(plan, "Plan");
  return ui.confirm("Continue?").catch(rethrowAsOnTrack);
}

// cli-kit reports Ctrl+C inside a prompt with its own error class; OnTrack has its own codes.
function rethrowAsOnTrack(error: unknown): never {
  const code = error instanceof Error && error.name === "CliError" ? (error as { code?: string }).code : undefined;
  if (code === "cancelled") throw new CliError("cancellation", "Cancelled.");
  throw error;
}

// Plans go to stderr, so that stream decides whether the roles in them are painted.
function planTheme(argv: readonly string[]): Theme {
  return createTheme(colorEnabled(process.stderr) && !argv.includes("--no-color"));
}

function confirmChatSend(details: ChatSendConfirmation, signal: AbortSignal, argv: readonly string[]): Promise<boolean> {
  const theme = planTheme(argv);
  return askToContinue(
    `${theme.dim("Send")}  ${theme.subject(JSON.stringify(details.message))}\n${theme.dim("  to")}  ${theme.target(`task ${details.task}`)} ${theme.dim(`in project ${details.projectId}`)}`,
    "Chat sending requires an interactive terminal or --yes after explicit user confirmation.",
    signal,
  );
}

// What is sent and where it lands are the two facts to check before saying yes, so each gets its own role and line.
function confirmTaskSubmit(plan: TaskSubmissionPlan, signal: AbortSignal, argv: readonly string[]): Promise<boolean> {
  const theme = planTheme(argv);
  const files = plan.uploads.map((upload, index) => `${index ? "        " : ""}${theme.subject(upload.path)} ${theme.dim(`${upload.requirementName}, ${upload.requirementType}, ${upload.bytes.length} bytes`)}`).join("\n");
  return askToContinue(
    `${theme.dim("Submit")}  ${files}\n${theme.dim("    to")}  ${theme.target(`task ${plan.task}`)} ${theme.dim(`in project ${plan.projectId}`)}  ${theme.dim("as")} ${theme.status(plan.type, STATUS_TONES)}\n${theme.dim(`Turnitin EULA accepted: ${plan.acceptTiiEula ? "yes" : "no"}`)}`,
    "Task submission requires an interactive terminal or --yes after explicit user confirmation.",
    signal,
  );
}

function confirmMutation(summary: string, signal: AbortSignal): Promise<boolean> {
  return askToContinue(summary, "Mutation requires an interactive terminal or --yes.", signal);
}

async function authLogout(signal: AbortSignal, ctx: ConfigContext): Promise<unknown> {
  const paths = ctx.paths();
  const { revokeStoredSession } = await import("./auth.js");
  // Ending the session upstream is a courtesy; a missing site config or a network failure must not block logout.
  let serverRevoked = false;
  try { serverRevoked = await revokeStoredSession(await authOptions(signal, ctx)); } catch { /* local logout still proceeds */ }
  const { cleanupLogoutArtifacts } = await import("./session-cache.js");
  const { defaultCacheDir } = await import("./read-cache.js");
  const cacheDir = ctx.env.ONTRACK_CONFIG?.trim() ? join(paths.configDir, "cache") : defaultCacheDir(ctx.env, ctx.platform);
  await cleanupLogoutArtifacts({
    sessionFile: paths.sessionFile,
    browserDir: join(paths.configDir, "browser"),
    cacheDir,
    platform: ctx.platform,
    signal,
  });
  return { logged_out: true, server_revoked: serverRevoked };
}

// First run on this machine: a person is asked which site they use and it is remembered;
// a pipe or an agent keeps the config error, which names the variable and the file.
async function ensureBaseUrl(ctx: ConfigContext, ui: Ui): Promise<void> {
  const paths = ctx.paths();
  if (!ui.interactive || configuredBaseUrl(ctx.env, ctx.config())) return;
  showWordmark(ui);
  ui.note(`Which OnTrack site do you use?\nThe address is saved to ${paths.configFile}.`, "One-time setup");
  const url = await ui.text("OnTrack URL", {
    placeholder: "https://ontrack.example.edu",
    validate: (value) => {
      try {
        resolveBaseUrl({ ONTRACK_BASE_URL: value }, {});
        return undefined;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  }).catch(rethrowAsOnTrack);
  await mkdir(dirname(paths.configFile), { recursive: true });
  await appendFile(paths.configFile, `base_url: ${resolveBaseUrl({ ONTRACK_BASE_URL: url }, {})}\n`);
  ctx.invalidate();
}

function applicationResolver(signal: AbortSignal, ctx: ConfigContext, ui: Ui): () => Promise<OnTrackApplication> {
  let application: Promise<OnTrackApplication> | undefined;
  return () => {
    application ??= ensureBaseUrl(ctx, ui).then(() => createApplication(signal, ctx)).catch(async (error: unknown) => {
      // A person with no session is walked through the browser sign-in once; an agent gets the auth error.
      if (!ui.interactive || !(error instanceof CliError) || error.category !== "auth") throw error;
      if (resolveCredentialSource(ctx.env, ctx.config())) {
        throw new CliError("auth", error.message, error.statusCode, "Explicit credentials override the cache. Replace or remove the invalid environment/config credentials before signing in through a browser.");
      }
      showWordmark(ui);
      ui.note(`${error.message}\nSign in once in your browser; later commands reuse that session.`, "One-time setup");
      if (!await ui.confirm("Sign in through the browser now?", { initial: true }).catch(rethrowAsOnTrack)) throw error;
      await authLogin(signal, ctx, ui);
      return createApplication(signal, ctx);
    });
    return application;
  };
}

async function authLogin(signal: AbortSignal, ctx: ConfigContext, ui: Ui, requestedMode?: LoginMode, pasteUsername?: string): Promise<unknown> {
  await ensureBaseUrl(ctx, ui);
  const paths = ctx.paths();
  const config = ctx.config();
  const baseUrl = resolveBaseUrl(ctx.env, config);
  const mode = requestedMode ?? (ui.interactive ? await ui.select<LoginMode>("How would you like to sign in?", [
    { value: "browser", label: "CLI browser (recommended)", hint: "Sign in once; no browser file permissions needed" },
    { value: "reuse", label: "Use my existing browser", hint: "Reuse its current session" },
    { value: "paste", label: "Paste browser credentials", hint: "Cookie header, cURL command, or sign-in response; input is hidden" },
  ]).catch(rethrowAsOnTrack) : "browser");
  const browserCookieProvider = async () => {
    const warnings: string[] = [];
    const candidates = await readBrowserCookies(baseUrl, {
      keychainPromptTimeoutMs: 8_000,
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      onWarning: (warning) => warnings.push(warning),
    });
    if (candidates.length > 0) return candidates;
    // No readable browser session (locked cookies, no Keychain/FDA, or not signed in yet).
    // Fall through to the loopback sign-in below instead of forcing a Files & Folders grant.
    if (warnings.some((warning) => !warning.endsWith("cookies database not found."))) {
      process.stderr.write("Browser cookie warning: Direct browser-cookie reuse is unavailable. Continuing with loopback sign-in.\n");
    }
    return candidates;
  };
  const { browserProfileForSite, loginAuthenticatedSession } = await import("./auth.js");
  const session = await loginAuthenticatedSession({
    baseUrl,
    sessionFile: paths.sessionFile,
    browserProfileDir: browserProfileForSite(paths.configDir, baseUrl),
    mode,
    signal,
    browserCookieProvider,
    ...(pasteUsername === undefined ? {} : { pasteUsername }),
    readSecret: async () => (await import("./secret-input.js")).readSecretLine(process.stdin, process.stderr, signal),
    onBrowserOpened: () => { process.stderr.write("Complete the OnTrack sign-in in the browser window. Press Ctrl-C to cancel.\n"); },
    onWarning: (message) => { process.stderr.write(`${message}\n`); },
    onLoginUrl: (url) => { process.stderr.write(`Sign-in URL: ${url}\n`); },
    onConsoleSnippet: (snippet) => {
      process.stderr.write(
        `\nAfter signing in, open the OnTrack tab (${baseUrl}), launch DevTools`
        + " (Cmd+Opt+J on macOS, Ctrl+Shift+J elsewhere), and paste this once"
        + " (Chrome may ask you to type \"allow pasting\" first):\n\n"
        + `${snippet}\n\n`,
      );
    },
    onBrowserWait: (timeoutMs) => {
      process.stderr.write(`Waiting up to ${Math.ceil(timeoutMs / 1_000)} seconds for the browser to hand back your session. Press Ctrl-C to cancel.\n`);
    },
    promptEnter: (message) => promptForBrowserLogin(message, signal),
    openBrowser: async (url) => (await import("./browser.js")).openSystemBrowser(url, { platform: ctx.platform }),
    oktaCredentials: async () => (await import("./okta-export.js")).exportOktaCredentials({ showMessages: true, signal }),
    onOktaProgress: announceOktaProgress,
  });
  return {
    username: session.username,
    auth_token_expiry: session.authTokenExpiry,
    renewal: mode === "okta" ? "okta" : session.renewalCookies ? "refresh_cookie" : "sign_in",
  };
}

async function authOptions(signal: AbortSignal, ctx: ConfigContext) {
  const paths = ctx.paths();
  const config = ctx.config();
  const baseUrl = resolveBaseUrl(ctx.env, config);
  const { browserProfileForSite } = await import("./auth.js");
  return {
    baseUrl,
    sessionFile: paths.sessionFile,
    env: ctx.env,
    config,
    signal,
    platform: ctx.platform,
    browserProfileDir: browserProfileForSite(paths.configDir, baseUrl),
  };
}

async function probeBrowserCookies(baseUrl: string, signal: AbortSignal): Promise<{ profiles: number; warnings: string[] }> {
  const warnings = new Set<string>();
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const candidates = await readBrowserCookies(baseUrl, {
    signal: bounded,
    onWarning: (warning) => {
      if (/database not found/i.test(warning)) return;
      if (/EPERM|EACCES|Permission denied/i.test(warning)) warnings.add("Browser data access is denied for this terminal or app. Allow access or use `auth login --browser`.");
      else if (/Keychain/i.test(warning)) warnings.add("Keychain did not authorize browser cookie decryption. Use `auth login --browser` to bypass the store.");
      else if (/node:sqlite/i.test(warning)) warnings.add("Browser cookies need SQLite support. Use Node.js 22.13+ or Bun.");
      else warnings.add("An existing browser's cookies could not be read.");
    },
  });
  if (signal.aborted) throw new CliError("cancellation", "Authentication cancelled.");
  if (bounded.aborted) warnings.add("Browser cookie probing timed out.");
  return { profiles: candidates.length, warnings: [...warnings] };
}

function announceRenewal(method: string): void {
  process.stderr.write(`Renewing the OnTrack session ${method === "Okta" ? "through Okta" : `in a ${method}`}...\n`);
}

// okta-auth's progress names hosts and steps only, never credentials or the landing URL.
function announceOktaProgress(message: string): void {
  process.stderr.write(`${message}\n`);
}

async function createApplication(
  signal: AbortSignal,
  ctx: ConfigContext,
  renew = false,
  seededAuthMethod?: Promise<AuthMethod | undefined>,
): Promise<OnTrackApplication> {
  const paths = ctx.paths();
  const config = ctx.config();
  const baseUrl = resolveBaseUrl(ctx.env, config);
  const [{ browserProfileForSite, renewalExpiryNotice, resolveAuthenticatedSession }, { OnTrackApplication }, { HttpClient }, { OnTrackClient }, { createClock }] = await Promise.all([
    import("./auth.js"),
    import("./application.js"),
    import("./http.js"),
    import("./ontrack.js"),
    import("./time.js"),
  ]);
  const announceRenewalExpiry = (expiresAt: Date): void => {
    process.stderr.write(`${renewalExpiryNotice(expiresAt, new Date())}\n`);
  };
  let session = await resolveAuthenticatedSession({
    baseUrl,
    sessionFile: paths.sessionFile,
    env: ctx.env,
    config,
    signal,
    browserProfileDir: browserProfileForSite(paths.configDir, baseUrl),
    onRenewing: announceRenewal,
    onRenewalExpiring: announceRenewalExpiry,
    // Runs only for a session signed in with `auth login --okta`, when it is due.
    oktaCredentials: async () => (await import("./okta-export.js")).exportOktaCredentials({ signal }),
    ...(renew ? { skipCache: true } : {}),
    browserCookieProvider: () => readBrowserCookies(baseUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]) }),
  });
  const sessionState = { current: session };
  const http = new HttpClient({
    baseUrl,
    credentials: { username: session.username, accessToken: session.accessToken },
    signal,
    // --verbose is the flag you reach for when a command feels slow, so it reports
    // the requests and their timings. Never the token: it is a header.
    ...(ctx.argv.includes("--verbose")
      ? { trace: (entry) => process.stderr.write(`${entry.method} ${entry.url} ${entry.status} ${entry.ms}ms\n`) }
      : {}),
    refresh: async (refreshSignal, rejected) => {
      const previousUsername = sessionState.current.username;
      const renewed = await resolveAuthenticatedSession({
        baseUrl,
        sessionFile: paths.sessionFile,
        env: ctx.env,
        config,
        signal: refreshSignal,
        browserProfileDir: browserProfileForSite(paths.configDir, baseUrl),
        skipCache: true,
        onRenewing: announceRenewal,
        oktaCredentials: async () => (await import("./okta-export.js")).exportOktaCredentials({ signal: refreshSignal }),
        rejectedAccessToken: rejected.accessToken,
        browserCookieProvider: () => readBrowserCookies(baseUrl, { signal: AbortSignal.any([refreshSignal, AbortSignal.timeout(8_000)]) }),
      });
      if (renewed.username !== previousUsername) {
        throw new CliError(
          "auth",
          `The signed-in OnTrack account changed from ${previousUsername} to ${renewed.username} during session renewal.`,
          undefined,
          "Re-run the command to use the new account.",
        );
      }
      session = renewed;
      sessionState.current = session;
      return { username: session.username, accessToken: session.accessToken };
    },
  });
  const client = new OnTrackClient(http);
  if (seededAuthMethod) client.seedAuthMethod(seededAuthMethod);
  let cache;
  if (!disableReadCache(ctx)) {
    const { ReadCache, defaultCacheDir } = await import("./read-cache.js");
    // Isolate disk cache alongside explicit ONTRACK_CONFIG sandboxes instead of touching ~/.cache.
    const cacheDir = ctx.env.ONTRACK_CONFIG?.trim()
      ? join(paths.configDir, "cache")
      : defaultCacheDir(ctx.env, ctx.platform);
    cache = new ReadCache({ cacheDir });
  }
  const fresh = hasFlagBeforeTerminator(ctx.argv, "--fresh");
  return new OnTrackApplication(sessionState, client, createClock(ctx.env.ONTRACK_NOW), signal, { cache, fresh });
}

export async function runCli(argv = process.argv.slice(2)): Promise<number> {
  // On Node 22.5–22.12 / 23.0–23.3 (before node:sqlite became unflagged), relaunch once BEFORE
  // dispatching any command so mid-command renewal can never re-execute a mutating command twice.
  const relaunched = await relaunchForNodeSqlite();
  if (relaunched !== undefined) return relaunched;
  const env = process.env;
  const platform = process.platform;
  const ctx = createConfigContext(env, platform, argv);
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  process.once("SIGINT", cancel);
  if (platform === "win32") process.once("SIGBREAK", cancel);
  // One rule for who is on the other end: a person at a terminal reading a table gets
  // asked for what they left out; a pipe, --json or an agent's shell gets the usage error.
  const ui = createUi({
    input: process.stdin,
    output: process.stderr,
    signal: controller.signal,
    interactive: detectAudience({ stdin: process.stdin, stdout: process.stdout, env, format: formatFromArgv(argv, process.stdout.isTTY === true) }) === "human",
  });
  try {
    const result = await executeCli(argv, {
      application: applicationResolver(controller.signal, ctx, ui),
      authLogin: (mode, username) => authLogin(controller.signal, ctx, ui, mode, username),
      authLogout: () => authLogout(controller.signal, ctx),
      authLocalStatus: async () => (await import("./auth.js")).localAuthStatus(await authOptions(controller.signal, ctx)),
      authRenew: async () => (await createApplication(controller.signal, ctx, true)).authCheck(),
      doctor: async (live, cookies) => {
        const [{ diagnoseAuth }, opts] = await Promise.all([
          import("./doctor.js"),
          authOptions(controller.signal, ctx),
        ]);
        return diagnoseAuth({
          ...opts,
          nodeVersion: process.versions.node,
          ...(Reflect.get(process.versions, "bun") ? { bunVersion: String(Reflect.get(process.versions, "bun")) } : {}),
          ...(live ? {
            liveCheck: async (liveCtx) => (await createApplication(controller.signal, ctx, false, liveCtx?.authMethod)).authCheck(),
          } : {}),
          ...(cookies ? { cookieProbe: () => probeBrowserCookies(opts.baseUrl, controller.signal) } : {}),
        });
      },
      mcpDeploy: async () => {
        const paths = ctx.paths();
        const { deployMcp } = await import("./mcp-deploy.js");
        return deployMcp({
          configDir: paths.configDir,
          baseUrl: resolveBaseUrl(ctx.env, ctx.config()),
          oktaCredentials: async () => (await import("./okta-export.js")).exportOktaCredentials({ showMessages: true, signal: controller.signal }),
          onProgress: (message) => { process.stderr.write(`${message}\n`); },
        });
      },
      mcpStatus: async () => (await import("./mcp-deploy.js")).mcpStatus({ configDir: ctx.paths().configDir }),
      mcpPair: async () => (await import("./mcp-deploy.js")).mcpPair({ configDir: ctx.paths().configDir }),
      confirmChatSend: (details) => confirmChatSend(details, controller.signal, argv),
      confirmTaskSubmit: (plan) => confirmTaskSubmit(plan, controller.signal, argv),
      confirmMutation: (summary) => confirmMutation(summary, controller.signal),
      interactive: process.stdin.isTTY === true,
      ui,
      stdoutIsTty: process.stdout.isTTY === true,
      stdoutColor: colorEnabled(process.stdout, env),
      // A pty that will not report its size still needs a table narrow enough to read.
      ...(terminalWidth() === undefined ? {} : { stdoutColumns: terminalWidth() as number }),
      runtime: {
        nodeVersion: process.versions.node,
        ...(Reflect.get(process.versions, "bun") ? { bunVersion: String(Reflect.get(process.versions, "bun")) } : {}),
      },
      onDiagnostic: (message) => { process.stderr.write(message); },
      version: VERSION,
    });
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.stdout) await writeOutput(result.stdout, result.output ? { output: result.output } : {});
    return result.exitCode;
  } finally {
    process.removeListener("SIGINT", cancel);
    if (platform === "win32") process.removeListener("SIGBREAK", cancel);
  }
}

function terminalWidth(): number | undefined {
  return process.stdout.columns || (process.stdout.isTTY ? 80 : undefined);
}
