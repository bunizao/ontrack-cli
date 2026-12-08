import { localAuthStatus, type ResolveAuthenticatedSessionOptions } from "./auth.js";
import { findChromiumBrowser, type ChromiumBrowser } from "./cdp-login.js";
import { CliError } from "./errors.js";
import type { AuthMethod } from "./ontrack.js";

export interface DoctorLiveCheckContext {
  readonly authMethod: Promise<AuthMethod | undefined>;
}

export interface DoctorOptions extends ResolveAuthenticatedSessionOptions {
  readonly nodeVersion: string;
  readonly bunVersion?: string;
  readonly findBrowser?: () => Promise<ChromiumBrowser | null>;
  readonly liveCheck?: (context?: DoctorLiveCheckContext) => Promise<unknown>;
  readonly cookieProbe?: () => Promise<{ profiles: number; warnings: readonly string[] }>;
}

function errorInfo(error: unknown): { code: string; message: string } {
  if (error instanceof CliError) return { code: error.category, message: error.message };
  return { code: "unknown", message: "The diagnostic check could not complete." };
}

export async function diagnoseAuth(options: DoctorOptions): Promise<Record<string, unknown>> {
  const authPromise: Promise<Record<string, unknown>> = localAuthStatus(options).catch((error: unknown) => {
    if (error instanceof CliError && error.category === "cancellation") throw error;
    return { error: errorInfo(error) };
  });

  const browserPromise: Promise<ChromiumBrowser | null> = options.findBrowser
    ? options.findBrowser()
    : findChromiumBrowser({
      url: options.baseUrl, isDone: () => false, env: options.env,
      ...(options.platform ? { platform: options.platform } : {}),
    });

  const siteResultPromise: Promise<{ readonly site: Record<string, unknown>; readonly authMethod?: AuthMethod }> = (async () => {
    try {
      const timeout = AbortSignal.timeout(5_000);
      const response = await (options.fetch ?? fetch)(`${options.baseUrl}/api/auth/method`, {
        headers: { Accept: "application/json" }, redirect: "error",
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
      if (!response.ok) throw new CliError("upstream_api", `Sign-in discovery returned HTTP ${response.status}.`);
      const value: unknown = await response.json();
      if (typeof value !== "object" || value === null || !("method" in value) || typeof value.method !== "string") {
        throw new CliError("upstream_contract", "Sign-in discovery returned an invalid method.");
      }
      const redirectTo = Reflect.get(value, "redirect_to");
      const authMethod: AuthMethod = typeof redirectTo === "string" || redirectTo === null
        ? { method: value.method, redirect_to: redirectTo }
        : { method: value.method };
      return { site: { reachable: true, auth_method: value.method }, authMethod };
    } catch (error) {
      if (options.signal?.aborted) throw new CliError("cancellation", "Authentication cancelled.");
      return { site: { reachable: false, error: errorInfo(error) } };
    }
  })();

  const authMethodPromise = siteResultPromise.then((result) => result.authMethod, () => undefined);

  const livePromise: Promise<Record<string, unknown> | undefined> = options.liveCheck
    ? options.liveCheck({ authMethod: authMethodPromise }).then((value) => {
      const data = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
      return { authenticated: true, projects: data.projects, unit_roles: data.unit_roles };
    }, (error: unknown) => {
      if (error instanceof CliError && error.category === "cancellation") throw error;
      return { authenticated: false, error: errorInfo(error) };
    })
    : Promise.resolve(undefined);

  const cookiePromise: Promise<Record<string, unknown> | undefined> = options.cookieProbe
    ? options.cookieProbe().catch((error: unknown) => {
      if (error instanceof CliError && error.category === "cancellation") throw error;
      return { error: errorInfo(error) };
    })
    : Promise.resolve(undefined);

  const [auth, browser, { site }, live, cookies] = await Promise.all([
    authPromise,
    browserPromise,
    siteResultPromise,
    livePromise,
    cookiePromise,
  ]);

  return {
    base_url: options.baseUrl,
    runtime: { engine: options.bunVersion ? "bun" : "node", version: options.bunVersion ?? options.nodeVersion },
    browser: { installed: Boolean(browser), name: browser?.name ?? null },
    site, auth,
    ...(live ? { live_session: live } : {}),
    ...(cookies ? { browser_cookies: cookies } : {}),
    recovery: auth.error && (auth.error as { code: string }).code === "config" ? "Fix the credential configuration reported above."
      : auth.error ? "Check the session key store. Unlock or authorize it if access is denied; sign in again if the key was lost."
      : site.reachable === false ? "Sign-in discovery is unavailable. Check the site URL and connection, then retry."
      : auth.credential_source === "environment" || auth.credential_source === "config" || auth.credential_source === "migration"
        ? "Explicit credentials override the cache. Replace or remove an invalid override before signing in through a browser."
        : auth.renewal === "okta" && auth.okta_blocked
          ? `Okta renewal stopped (${String(auth.okta_blocked)}). Fix the credentials in okta-auth, then run \`ontrack auth login --okta\`.`
        : auth.renewal === "okta" || auth.renewal === "refresh_cookie" || auth.renewal === "browser"
          ? "Run `ontrack auth renew` to verify and renew the session."
          : browser ? "Run `ontrack auth login --browser`." : "Run `ontrack auth login --paste` or `--manual`.",
  };
}
