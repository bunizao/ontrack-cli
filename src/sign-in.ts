// Node sign-in for an OnTrack site, published as `ontrack/sign-in`: the same chain `ontrack auth
// login` runs (ONTRACK_USERNAME and ONTRACK_TOKEN, a session cached on disk, the everyday
// browser's cookies, an opt-in Okta sign-in, then a CLI-owned Chromium). unicorn signs in with it
// on a CLI host, and `openService` hands back an OnTrackService that renews its own session and
// can read local files, so every Operation in the catalog runs, `submit` included.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { OnTrackService } from "./application-core.js";
import {
  browserProfileForSite,
  loginAuthenticatedSession,
  resolveAuthenticatedSession,
  revokeStoredSession,
  type AuthenticatedSession,
  type LoginMode,
} from "./auth.js";
import { authenticationCookieCandidates } from "./browser-cookies.js";
import { openSystemBrowser } from "./browser.js";
import { loadConfig, resolveConfigPaths, type ConfigPaths, type Environment, type OnTrackConfig } from "./config.js";
import { CliError } from "./errors.js";
import { HttpClient } from "./http.js";
import { OnTrackClient } from "./ontrack.js";
import { createClock } from "./time.js";
import { prepareUploads } from "./uploads.js";

export {
  authenticateWithPastedCredentials,
  localAuthStatus,
  loginAuthenticatedSession,
  resolveAuthenticatedSession,
  revokeStoredSession,
  type AuthenticatedSession,
  type LoginAuthenticatedSessionOptions,
  type LoginMode,
  type ResolveAuthenticatedSessionOptions,
  type SessionProvenance,
} from "./auth.js";
export { loadConfig, resolveBaseUrl, resolveConfigPaths, type ConfigPaths, type Environment, type OnTrackConfig } from "./config.js";
export { prepareUploads } from "./uploads.js";

/** Where a host program runs: the site, the environment, and how it talks to the person. */
export interface OnTrackHost {
  /** The site root, e.g. https://ontrack.example.edu. */
  readonly baseUrl: string;
  readonly env: Environment;
  readonly homeDir?: string;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
  /** Progress and instructions in plain words; never a credential. Defaults to silence. */
  readonly say?: (message: string) => void;
}

export interface SignInOptions extends OnTrackHost {
  /** Defaults to "browser": a Chromium the CLI owns, which needs no access to the person's browser files. */
  readonly mode?: LoginMode;
  /** With mode "paste": the cookie header, cURL command or sign-in response. */
  readonly pastedCredentials?: string;
  readonly pasteUsername?: string;
  /** Asks the person to confirm before the manual sign-in opens a browser; rejects to cancel. */
  readonly promptEnter?: (message: string) => Promise<void>;
  /** The Okta username, password and TOTP secret, read only when mode is "okta". */
  readonly oktaCredentials?: () => Promise<{ username: string; password: string; totpSecret: string }>;
}

function hostPaths(host: OnTrackHost): { paths: ConfigPaths; config: OnTrackConfig } {
  const cwd = host.cwd ?? process.cwd();
  const paths = resolveConfigPaths({
    env: host.env,
    platform: host.platform ?? process.platform,
    homeDir: host.homeDir ?? homedir(),
    cwd,
    cwdConfigExists: existsSync(join(cwd, "config.yaml")),
  });
  return { paths, config: loadConfig(paths) };
}

function cookieProvider(host: OnTrackHost) {
  return () => authenticationCookieCandidates(host.baseUrl, {
    signal: host.signal ? AbortSignal.any([host.signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
  });
}

/** Sign in as `ontrack auth login` does and keep the session in the cache the CLI shares. */
export async function signIn(options: SignInOptions): Promise<AuthenticatedSession> {
  const { paths } = hostPaths(options);
  const say = options.say ?? (() => undefined);
  return loginAuthenticatedSession({
    baseUrl: options.baseUrl,
    sessionFile: paths.sessionFile,
    browserProfileDir: browserProfileForSite(paths.configDir, options.baseUrl),
    mode: options.mode ?? "browser",
    browserCookieProvider: cookieProvider(options),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.pastedCredentials === undefined ? {} : { pastedCredentials: options.pastedCredentials }),
    ...(options.pasteUsername === undefined ? {} : { pasteUsername: options.pasteUsername }),
    ...(options.oktaCredentials ? { oktaCredentials: options.oktaCredentials } : {}),
    ...(options.promptEnter ? { promptEnter: options.promptEnter } : {}),
    openBrowser: (url) => openSystemBrowser(url, { platform: options.platform ?? process.platform }),
    onBrowserOpened: () => say("Complete the OnTrack sign-in in the browser window."),
    onWarning: say,
    onLoginUrl: (url) => say(`Sign-in URL: ${url}`),
    onConsoleSnippet: (snippet) => say(`After signing in, open the OnTrack tab, launch DevTools and paste this once:\n\n${snippet}\n`),
    onBrowserWait: (timeoutMs) => say(`Waiting up to ${Math.ceil(timeoutMs / 1_000)} seconds for the browser to hand back your session.`),
    onOktaProgress: say,
  });
}

/** Forget the cached session for this site. Returns whether there was one. */
export async function signOut(host: OnTrackHost): Promise<boolean> {
  const { paths, config } = hostPaths(host);
  return revokeStoredSession({ baseUrl: host.baseUrl, sessionFile: paths.sessionFile, env: host.env, config, ...(host.fetch ? { fetch: host.fetch } : {}) });
}

/**
 * A signed-in service for the Operation catalog. It resolves the session the way every `ontrack`
 * command does, renews it when OnTrack rejects the access token, and reads local files for
 * `submit`. Throws an auth error when the person has to sign in again.
 */
export async function openService(host: OnTrackHost & { readonly oktaCredentials?: SignInOptions["oktaCredentials"] }): Promise<{ service: OnTrackService; session: AuthenticatedSession }> {
  const { paths, config } = hostPaths(host);
  const say = host.say ?? (() => undefined);
  const shared = {
    baseUrl: host.baseUrl,
    sessionFile: paths.sessionFile,
    env: host.env,
    config,
    browserProfileDir: browserProfileForSite(paths.configDir, host.baseUrl),
    browserCookieProvider: cookieProvider(host),
    onRenewing: (method: string) => say(`Renewing the OnTrack session (${method})…`),
    ...(host.fetch ? { fetch: host.fetch } : {}),
    ...(host.oktaCredentials ? { oktaCredentials: host.oktaCredentials } : {}),
  };
  let session = await resolveAuthenticatedSession({ ...shared, ...(host.signal ? { signal: host.signal } : {}) });
  const state = { current: session };
  const http = new HttpClient({
    baseUrl: host.baseUrl,
    credentials: { username: session.username, accessToken: session.accessToken },
    ...(host.signal ? { signal: host.signal } : {}),
    ...(host.fetch ? { fetch: host.fetch } : {}),
    refresh: async (signal, rejected) => {
      const previous = state.current.username;
      const renewed = await resolveAuthenticatedSession({ ...shared, signal, skipCache: true, rejectedAccessToken: rejected.accessToken });
      if (renewed.username !== previous) {
        throw new CliError("auth", `The signed-in OnTrack account changed from ${previous} to ${renewed.username} during session renewal.`, undefined, "Re-run the command to use the new account.");
      }
      session = renewed;
      state.current = session;
      return { username: session.username, accessToken: session.accessToken };
    },
  });
  const service = new OnTrackService(state, new OnTrackClient(http), createClock(host.env.ONTRACK_NOW), (files, requirements) => prepareUploads(files, requirements, host.signal));
  return { service, session };
}
