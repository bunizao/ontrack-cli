import {
  ALL_PROFILES,
  getCookies as extractCookies,
  type Cookie,
  type BrowserName,
  type GetCookiesOptions,
  type GetCookiesResult,
  type ProfileType,
} from "@steipete/sweet-cookie";
import { access, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { posix } from "node:path";

export interface BrowserCookie {
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly path?: string;
  readonly secure?: boolean;
  readonly expires?: string | number;
}

export interface BrowserCookieCandidate {
  readonly source: string;
  readonly cookies: readonly BrowserCookie[];
}

export type CookieExtractor = (options: GetCookiesOptions) => Promise<GetCookiesResult>;

export interface BrowserCookieOptions {
  readonly fileExists?: (path: string) => boolean;
  readonly getCookies?: CookieExtractor;
  readonly homeDir?: string;
  readonly keychainPromptTimeoutMs?: number;
  readonly onWarning?: (warning: string) => void;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

const COOKIE_NAMES = ["username", "refresh_token"] as const;
const CHROMIUM_PROFILE_NAMES = ["Default", "Guest Profile", ...Array.from({ length: 50 }, (_, index) => `Profile ${index + 1}`)];
const CHROMIUM_PROFILE_ORDER = new Map(CHROMIUM_PROFILE_NAMES.map((name, index) => [name, index]));

export async function authenticationCookieCandidates(
  baseUrl: string,
  options: BrowserCookieOptions = {},
): Promise<BrowserCookieCandidate[]> {
  return browserCookieCandidates(baseUrl, options);
}

type ProbeOutcome =
  | { readonly ok: true; readonly browser: BrowserName; readonly result: GetCookiesResult }
  | { readonly ok: false; readonly browser: BrowserName; readonly error: unknown };

// Process-wide FIFO queue for macOS Chromium-family cookie probes (Chrome/Edge) so concurrent
// callers in the same process (e.g. `doctor --live --cookies` + renewal) never trigger
// overlapping Safe Storage Keychain prompts. The slot stays held until the underlying extractor
// settles even if the caller times out early.
let macosChromiumQueue: Promise<void> | undefined;

async function runBrowserProbe(
  browser: BrowserName,
  request: GetCookiesOptions,
  deadline: number,
  keychainPromptTimeoutMs: number | undefined,
  getCookies: CookieExtractor,
  signal: AbortSignal | undefined,
  onProbeSettled?: () => void,
): Promise<ProbeOutcome> {
  if (signal?.aborted) {
    onProbeSettled?.();
    return { ok: false, browser, error: Object.assign(new Error("Browser cookie read cancelled"), { code: "ABORT" }) };
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    onProbeSettled?.();
    return { ok: false, browser, error: Object.assign(new Error("Browser cookie read timed out"), { code: "TIMEOUT" }) };
  }
  const probeTimeoutMs = Math.min(keychainPromptTimeoutMs ?? 5_000, remaining);
  request.timeoutMs = Math.min(request.timeoutMs ?? probeTimeoutMs, remaining);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let probe: Promise<GetCookiesResult>;
  try {
    probe = Promise.resolve(getCookies(request));
  } catch (error) {
    probe = Promise.reject(error);
  }
  // Suppress late rejections if timeout or abort wins the race first, and hold any shared
  // Chromium Keychain slot until the extractor itself settles.
  probe.catch(() => {}).finally(() => { onProbeSettled?.(); });
  try {
    const result = await Promise.race([
      probe,
      new Promise<GetCookiesResult>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error("Browser cookie read timed out"), { code: "TIMEOUT" }));
        }, remaining);
        onAbort = () => reject(Object.assign(new Error("Browser cookie read cancelled"), { code: "ABORT" }));
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
      }),
    ]);
    return { ok: true, browser, result };
  } catch (error) {
    return { ok: false, browser, error };
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

async function runSerializedMacosChromiumProbe(
  browser: BrowserName,
  request: GetCookiesOptions,
  deadline: number,
  keychainPromptTimeoutMs: number | undefined,
  getCookies: CookieExtractor,
  signal: AbortSignal | undefined,
): Promise<ProbeOutcome> {
  if (signal?.aborted) {
    return { ok: false, browser, error: Object.assign(new Error("Browser cookie read cancelled"), { code: "ABORT" }) };
  }
  const previous = macosChromiumQueue;
  let release!: () => void;
  let released = false;
  const releaseOnce = (): void => {
    if (released) return;
    released = true;
    release();
  };
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous ? previous.then(() => gate, () => gate) : gate;
  macosChromiumQueue = tail;
  tail.finally(() => {
    if (macosChromiumQueue === tail) macosChromiumQueue = undefined;
  });

  if (previous) {
    const waitBudget = deadline - Date.now();
    if (waitBudget <= 0) {
      releaseOnce();
      return { ok: false, browser, error: Object.assign(new Error("Browser cookie read timed out"), { code: "TIMEOUT" }) };
    }
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        previous,
        new Promise<never>((_resolve, reject) => {
          waitTimer = setTimeout(() => {
            reject(Object.assign(new Error("Browser cookie read timed out"), { code: "TIMEOUT" }));
          }, waitBudget);
          onAbort = () => reject(Object.assign(new Error("Browser cookie read cancelled"), { code: "ABORT" }));
          signal?.addEventListener("abort", onAbort, { once: true });
          if (signal?.aborted) onAbort();
        }),
      ]);
    } catch (error) {
      releaseOnce();
      return { ok: false, browser, error };
    } finally {
      clearTimeout(waitTimer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  return runBrowserProbe(browser, request, deadline, keychainPromptTimeoutMs, getCookies, signal, releaseOnce);
}

export async function browserCookieCandidates(
  baseUrl: string,
  options: BrowserCookieOptions = {},
): Promise<BrowserCookieCandidate[]> {
  if (options.signal?.aborted) return [];
  const requestUrl = new URL("/api/auth/access-token", baseUrl).href;
  const platform = options.platform ?? process.platform;
  const browsers = platform === "darwin"
    ? ["chrome", "edge", "firefox", "safari"] as const
    : ["chrome", "edge", "firefox"] as const;
  const getCookies = options.getCookies ?? extractCookies;
  const budgetMs = options.timeoutMs ?? options.keychainPromptTimeoutMs ?? 8_000;
  const deadline = Date.now() + budgetMs;

  const requests = await Promise.all(
    browsers.map(async (browser) => ({
      browser,
      request: await cookieRequest(requestUrl, browser, platform, options),
    })),
  );
  if (options.signal?.aborted) return [];

  const outcomesByBrowser = new Map<BrowserName, ProbeOutcome>();
  if (platform === "darwin") {
    // On macOS, Chrome and Edge both request Safe Storage Keychain authorization; serialize
    // Chromium-family probes through the process-wide queue so concurrent callers never overlap
    // Keychain prompts, while probing Firefox and Safari concurrently.
    const chromium = requests.filter(({ browser }) => browser === "chrome" || browser === "edge");
    const other = requests.filter(({ browser }) => browser !== "chrome" && browser !== "edge");
    await Promise.all([
      (async () => {
        for (const { browser, request } of chromium) {
          outcomesByBrowser.set(
            browser,
            await runSerializedMacosChromiumProbe(browser, request, deadline, options.keychainPromptTimeoutMs, getCookies, options.signal),
          );
        }
      })(),
      ...other.map(async ({ browser, request }) => {
        outcomesByBrowser.set(
          browser,
          await runBrowserProbe(browser, request, deadline, options.keychainPromptTimeoutMs, getCookies, options.signal),
        );
      }),
    ]);
  } else {
    await Promise.all(requests.map(async ({ browser, request }) => {
      outcomesByBrowser.set(
        browser,
        await runBrowserProbe(browser, request, deadline, options.keychainPromptTimeoutMs, getCookies, options.signal),
      );
    }));
  }

  const results: GetCookiesResult[] = [];
  const warnings = new Set<string>();
  for (const browser of browsers) {
    const outcome = outcomesByBrowser.get(browser);
    if (!outcome) continue;
    if (outcome.ok) {
      results.push(outcome.result);
      for (const warning of outcome.result.warnings) {
        warnings.add(normalizeWarning(outcome.browser, warning, platform));
      }
    } else {
      const err = outcome.error;
      const code = typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : undefined;
      if (code === "ABORT") continue;
      warnings.add(extractorFailure(outcome.browser, err, platform));
    }
  }
  for (const warning of warnings) options.onWarning?.(warning);

  const groups = new Map<string, { readonly source: string; readonly cookies: BrowserCookie[] }>();
  for (const cookie of results.flatMap((result) => result.cookies)) {
    if (!COOKIE_NAMES.includes(cookie.name as (typeof COOKIE_NAMES)[number])) continue;
    const browser = cookie.source?.browser ?? "browser";
    const profile = cookie.source?.profile ?? "default";
    const source = [browser, profile, cookie.source?.storeId ?? cookie.source?.origin].filter(Boolean).join(":");
    const sourceKey = JSON.stringify([browser, profile, cookie.source?.storeId, cookie.source?.origin]);
    const mapped = mapCookie(cookie);
    if (!mapped) continue;
    const group = groups.get(sourceKey) ?? { source, cookies: [] };
    group.cookies.push(mapped);
    groups.set(sourceKey, group);
  }

  return [...groups.values()].flatMap(({ source, cookies }): BrowserCookieCandidate[] => {
    const pair = COOKIE_NAMES.map((name) => cookies.find((cookie) => cookie.name === name));
    if (pair.some((cookie) => !cookie)) return [];
    return [{ source, cookies: pair as BrowserCookie[] }];
  });
}

async function cookieRequest(
  url: string,
  browser: BrowserName,
  platform: NodeJS.Platform,
  options: BrowserCookieOptions,
): Promise<GetCookiesOptions> {
  const profile = platform === "darwin" && (browser === "chrome" || browser === "edge")
    ? await macosChromiumProfiles(browser, options)
    : ALL_PROFILES;
  return {
    url,
    names: [...COOKIE_NAMES],
    browsers: [browser],
    chromeProfile: browser === "chrome" ? profile : ALL_PROFILES,
    edgeProfile: browser === "edge" ? profile : ALL_PROFILES,
    firefoxProfile: ALL_PROFILES,
    mode: "merge",
    timeoutMs: options.keychainPromptTimeoutMs ?? 5_000,
  };
}

async function pathReadable(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

async function macosChromiumProfiles(
  browser: "chrome" | "edge",
  options: BrowserCookieOptions,
): Promise<ProfileType> {
  const home = options.homeDir ?? homedir();
  const macPath = posix.join;
  const roots = browser === "chrome"
    ? [
      macPath(home, "Library/Application Support/Google/Chrome"),
      macPath(home, "Library/Application Support/BraveSoftware/Brave-Browser"),
    ]
    : [macPath(home, "Library/Application Support/Microsoft Edge")];
  if (options.fileExists) {
    const fileExists = options.fileExists;
    const found = CHROMIUM_PROFILE_NAMES.filter((name) => roots.some((root) => [
      macPath(root, name, "Cookies"),
      macPath(root, name, "Network/Cookies"),
    ].some(fileExists)));
    return found.length ? found : ALL_PROFILES;
  }
  // 1-2 readdir calls instead of 312 synchronous existsSync calls across 52 guessed profiles.
  const discovered = new Set<string>();
  await Promise.all(roots.map(async (root) => {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    const candidates = entries
      .filter((entry) => entry.isDirectory() && CHROMIUM_PROFILE_ORDER.has(entry.name))
      .map((entry) => entry.name);
    await Promise.all(candidates.map(async (name) => {
      if (await pathReadable(macPath(root, name, "Cookies")) || await pathReadable(macPath(root, name, "Network/Cookies"))) {
        discovered.add(name);
      }
    }));
  }));
  if (discovered.size === 0) return ALL_PROFILES;
  return [...discovered].sort((left, right) => (CHROMIUM_PROFILE_ORDER.get(left) ?? 0) - (CHROMIUM_PROFILE_ORDER.get(right) ?? 0));
}

function extractorFailure(browser: BrowserName, error: unknown, platform: NodeJS.Platform): string {
  const code = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" ? error.code : undefined;
  if (code === "EPERM" || code === "EACCES") {
    return permissionWarning(browser, code, platform);
  }
  return `Could not read ${browser} cookies${code ? ` (${code})` : ""}.`;
}

function normalizeWarning(browser: BrowserName, warning: string, platform: NodeJS.Platform): string {
  if (platform === "darwin" && /Failed to read macOS Keychain/iu.test(warning)) {
    const label = `${browser[0]?.toUpperCase() ?? ""}${browser.slice(1)}`;
    return `macOS Keychain did not authorize ${label} cookie decryption. Approve the Touch ID prompt for ontrack, then retry.`;
  }
  const code = warning.match(/\b(EPERM|EACCES)\b/iu)?.[1]?.toUpperCase();
  return code === "EPERM" || code === "EACCES"
    ? permissionWarning(browser, code, platform)
    : warning;
}

function permissionWarning(browser: BrowserName, code: "EPERM" | "EACCES", platform: NodeJS.Platform): string {
  const label = `${browser[0]?.toUpperCase() ?? ""}${browser.slice(1)}`;
  const action = platform === "darwin"
    ? `In System Settings > Privacy & Security > Files & Folders, enable ${label} for the terminal or app that launched ontrack, then retry.`
    : "Allow the terminal or app that launched ontrack to access browser data, then retry.";
  return `Permission denied while reading ${label} cookies (${code}). ${action}`;
}

function mapCookie(cookie: Cookie): BrowserCookie | undefined {
  const domain = cookie.domain ?? hostnameFrom(cookie.url);
  if (!domain) return undefined;
  return {
    name: cookie.name,
    value: cookie.value,
    domain,
    ...(cookie.path ? { path: cookie.path } : {}),
    ...(cookie.secure !== undefined ? { secure: cookie.secure } : {}),
    ...(cookie.expires !== undefined ? { expires: cookie.expires } : {}),
  };
}

function hostnameFrom(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const hostname = new URL(value).hostname;
    return hostname || undefined;
  } catch {
    return undefined;
  }
}
