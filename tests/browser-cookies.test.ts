import assert from "node:assert/strict";

import { ALL_PROFILES, type GetCookiesOptions, type GetCookiesResult } from "@steipete/sweet-cookie";

import {
  authenticationCookieCandidates,
  browserCookieCandidates,
  type CookieExtractor,
} from "../src/browser-cookies.js";

export async function test_authentication_cookie_discovery_uses_browser_cookies_only(): Promise<void> {
  const candidates = await authenticationCookieCandidates("https://ontrack.example.edu", {
    platform: "linux",
    getCookies: async (options) => ({
      cookies: options.browsers?.[0] === "chrome" ? [
        { name: "username", value: "chrome-user", domain: "ontrack.example.edu", path: "/api/auth", source: { browser: "chrome" } },
        { name: "refresh_token", value: "chrome-refresh", domain: "ontrack.example.edu", path: "/api/auth", source: { browser: "chrome" } },
      ] : [],
      warnings: [],
    }),
  });

  assert.deepEqual(candidates.map((candidate) => candidate.source), ["chrome:default"]);
}

export async function test_browser_cookie_discovery_reads_supported_browsers_and_all_profiles(): Promise<void> {
  const received: GetCookiesOptions[] = [];
  const getCookies: CookieExtractor = async (options) => {
    received.push(options);
    return { cookies: [], warnings: [] };
  };

  await browserCookieCandidates("https://ontrack.example.edu", { getCookies, platform: "linux" });

  assert.deepEqual(received.map((options) => options.browsers), [
    ["chrome"], ["edge"], ["firefox"],
  ]);
  for (const options of received) {
    assert.equal(options.url, "https://ontrack.example.edu/api/auth/access-token");
    assert.deepEqual(options.names, ["username", "refresh_token"]);
    assert.equal(options.chromeProfile, ALL_PROFILES);
    assert.equal(options.edgeProfile, ALL_PROFILES);
    assert.equal(options.firefoxProfile, ALL_PROFILES);
  }
}

export async function test_interactive_cookie_discovery_forwards_the_keychain_prompt_timeout(): Promise<void> {
  const received: GetCookiesOptions[] = [];
  await authenticationCookieCandidates("https://ontrack.example.edu", {
    platform: "darwin",
    keychainPromptTimeoutMs: 120_000,
    getCookies: async (options) => {
      received.push(options);
      return { cookies: [], warnings: [] };
    },
  });

  assert.equal(received.length, 4);
  assert.ok(received.every((options) => (options.timeoutMs ?? 0) <= 120_000 && (options.timeoutMs ?? 0) > 0));
}

export async function test_macos_chromium_profiles_are_probed_without_reading_the_protected_root(): Promise<void> {
  const received: GetCookiesOptions[] = [];
  await browserCookieCandidates("https://ontrack.example.edu", {
    platform: "darwin",
    homeDir: "/Users/example",
    fileExists: (path) => path.endsWith("/Google/Chrome/Default/Cookies")
      || path.endsWith("/Google/Chrome/Profile 3/Cookies"),
    getCookies: async (options) => {
      received.push(options);
      return { cookies: [], warnings: [] };
    },
  });

  const byBrowser = new Map(received.map((options) => [options.browsers?.[0], options]));
  assert.deepEqual(byBrowser.get("chrome")?.chromeProfile, ["Default", "Profile 3"]);
  assert.equal(byBrowser.get("edge")?.edgeProfile, ALL_PROFILES);
  assert.equal(byBrowser.get("firefox")?.firefoxProfile, ALL_PROFILES);
  assert.deepEqual(byBrowser.get("safari")?.browsers, ["safari"]);
}

export async function test_browser_cookie_discovery_keeps_browser_profiles_separate(): Promise<void> {
  const result: GetCookiesResult = {
    cookies: [
      { name: "username", value: "alice", domain: "ontrack.example.edu", path: "/api/auth", source: { browser: "chrome", profile: "Default" } },
      { name: "refresh_token", value: "alice-refresh", domain: "ontrack.example.edu", path: "/api/auth", source: { browser: "chrome", profile: "Default" } },
      { name: "username", value: "bob", domain: "ontrack.example.edu", path: "/api/auth", source: { browser: "firefox", profile: "work" } },
      { name: "refresh_token", value: "bob-refresh", domain: "ontrack.example.edu", path: "/api/auth", source: { browser: "firefox", profile: "work" } },
    ],
    warnings: [],
  };

  const candidates = await browserCookieCandidates("https://ontrack.example.edu", {
    platform: "linux",
    getCookies: async (options) => ({
      cookies: result.cookies.filter((cookie) => cookie.source?.browser === options.browsers?.[0]),
      warnings: [],
    }),
  });

  assert.deepEqual(candidates.map((candidate) => candidate.source), ["chrome:Default", "firefox:work"]);
  assert.deepEqual(candidates.map((candidate) => candidate.cookies.map(({ name, value }) => [name, value])), [
    [["username", "alice"], ["refresh_token", "alice-refresh"]],
    [["username", "bob"], ["refresh_token", "bob-refresh"]],
  ]);
}

export async function test_browser_cookie_discovery_rejects_a_non_reusable_username_cookie(): Promise<void> {
  const candidates = await browserCookieCandidates("https://ontrack.example.edu", {
    platform: "linux",
    getCookies: async (options) => ({
      cookies: options.browsers?.[0] === "chrome"
        ? [{ name: "username", value: "alice", domain: "ontrack.example.edu", source: { browser: "chrome" } }]
        : [],
      warnings: [],
    }),
  });

  assert.deepEqual(candidates, []);
}

export async function test_browser_cookie_discovery_keeps_chromium_stores_separate(): Promise<void> {
  const candidates = await browserCookieCandidates("https://ontrack.example.edu", {
    platform: "darwin",
    getCookies: async (options) => {
      if (options.browsers?.[0] !== "chrome") return { cookies: [], warnings: [] };
      return {
        cookies: [
          { name: "username", value: "chrome-user", domain: "ontrack.example.edu", source: { browser: "chrome", profile: "Default", storeId: "chrome" } },
          { name: "refresh_token", value: "chrome-refresh", domain: "ontrack.example.edu", source: { browser: "chrome", profile: "Default", storeId: "chrome" } },
          { name: "username", value: "brave-user", domain: "ontrack.example.edu", source: { browser: "chrome", profile: "Default", storeId: "brave" } },
          { name: "refresh_token", value: "brave-refresh", domain: "ontrack.example.edu", source: { browser: "chrome", profile: "Default", storeId: "brave" } },
        ],
        warnings: [],
      };
    },
  });

  assert.deepEqual(candidates.map((candidate) => candidate.cookies.map(({ value }) => value)), [
    ["chrome-user", "chrome-refresh"],
    ["brave-user", "brave-refresh"],
  ]);
}

export async function test_browser_cookie_discovery_reports_warnings_without_exposing_cookie_values(): Promise<void> {
  const warnings: string[] = [];
  const getCookies: CookieExtractor = async () => ({
    cookies: [],
    warnings: ["Chrome v20 cookies require the Sweet Cookie extension exporter."],
  });

  const candidates = await browserCookieCandidates("https://ontrack.example.edu", {
    getCookies,
    platform: "linux",
    onWarning: (warning) => warnings.push(warning),
  });

  assert.deepEqual(candidates, []);
  assert.deepEqual(warnings, ["Chrome v20 cookies require the Sweet Cookie extension exporter."]);
}

export async function test_browser_cookie_discovery_continues_after_one_browser_fails(): Promise<void> {
  const warnings: string[] = [];
  const candidates = await browserCookieCandidates("https://ontrack.example.edu", {
    platform: "linux",
    onWarning: (warning) => warnings.push(warning),
    getCookies: async (options) => {
      if (options.browsers?.[0] === "chrome") throw new Error("profile is locked");
      if (options.browsers?.[0] !== "firefox") return { cookies: [], warnings: [] };
      return {
        cookies: [
          { name: "username", value: "alice", domain: "ontrack.example.edu", source: { browser: "firefox" } },
          { name: "refresh_token", value: "refresh", domain: "ontrack.example.edu", source: { browser: "firefox" } },
        ],
        warnings: [],
      };
    },
  });

  assert.equal(candidates[0]?.source, "firefox:default");
  assert.deepEqual(warnings, ["Could not read chrome cookies."]);
}

export async function test_browser_cookie_discovery_preserves_permission_failures(): Promise<void> {
  const warnings: string[] = [];
  await browserCookieCandidates("https://ontrack.example.edu", {
    platform: "linux",
    onWarning: (warning) => warnings.push(warning),
    getCookies: async (options) => {
      if (options.browsers?.[0] === "chrome") {
        throw Object.assign(new Error("secret details must not escape"), { code: "EPERM" });
      }
      return { cookies: [], warnings: [] };
    },
  });

  assert.deepEqual(warnings, [
    "Permission denied while reading Chrome cookies (EPERM). Allow the terminal or app that launched ontrack to access browser data, then retry.",
  ]);
  assert.doesNotMatch(warnings.join("\n"), /secret details/u);
}

export async function test_macos_permission_warnings_explain_files_and_folders_without_leaking_paths(): Promise<void> {
  const warnings: string[] = [];
  await browserCookieCandidates("https://ontrack.example.edu", {
    platform: "darwin",
    onWarning: (warning) => warnings.push(warning),
    getCookies: async (options) => ({
      cookies: [],
      warnings: options.browsers?.[0] === "chrome"
        ? ["Failed to copy Chrome cookie DB: EPERM: operation not permitted, copyfile '/Users/private/Cookies' -> '/tmp/private/Cookies'"]
        : [],
    }),
  });

  assert.deepEqual(warnings, [
    "Permission denied while reading Chrome cookies (EPERM). In System Settings > Privacy & Security > Files & Folders, enable Chrome for the terminal or app that launched ontrack, then retry.",
  ]);
  assert.doesNotMatch(warnings.join("\n"), /Users|\/tmp/u);
}

export async function test_macos_keychain_denial_is_not_reported_as_full_disk_access(): Promise<void> {
  const warnings: string[] = [];
  await browserCookieCandidates("https://ontrack.example.edu", {
    platform: "darwin",
    onWarning: (warning) => warnings.push(warning),
    getCookies: async (options) => ({
      cookies: [],
      warnings: options.browsers?.[0] === "chrome"
        ? ["Failed to read macOS Keychain (Chrome Safe Storage): EPERM: user denied"]
        : [],
    }),
  });

  assert.deepEqual(warnings, [
    "macOS Keychain did not authorize Chrome cookie decryption. Approve the Touch ID prompt for ontrack, then retry.",
  ]);
  assert.doesNotMatch(warnings.join("\n"), /Full Disk Access|user denied/u);
}

export async function test_macos_safari_permission_warning_names_the_safari_toggle(): Promise<void> {
  const warnings: string[] = [];
  await browserCookieCandidates("https://ontrack.example.edu", {
    platform: "darwin",
    onWarning: (warning) => warnings.push(warning),
    getCookies: async (options) => ({
      cookies: [],
      warnings: options.browsers?.[0] === "safari"
        ? ["Failed to read Safari cookies: EPERM"]
        : [],
    }),
  });

  assert.deepEqual(warnings, [
    "Permission denied while reading Safari cookies (EPERM). In System Settings > Privacy & Security > Files & Folders, enable Safari for the terminal or app that launched ontrack, then retry.",
  ]);
}

export async function test_browser_cookie_discovery_maps_url_only_cookies_to_the_request_host(): Promise<void> {
  const result: GetCookiesResult = {
    cookies: [
      { name: "username", value: "alice", url: "https://ontrack.example.edu", source: { browser: "safari" } },
      { name: "refresh_token", value: "refresh", url: "https://ontrack.example.edu", source: { browser: "safari" } },
    ],
    warnings: [],
  };
  const candidates = await browserCookieCandidates("https://ontrack.example.edu", {
    platform: "darwin",
    getCookies: async (options) => ({
      cookies: result.cookies.filter((cookie) => cookie.source?.browser === options.browsers?.[0]),
      warnings: [],
    }),
  });

  assert.deepEqual(candidates, [{
    source: "safari:default",
    cookies: [
      { name: "username", value: "alice", domain: "ontrack.example.edu" },
      { name: "refresh_token", value: "refresh", domain: "ontrack.example.edu" },
    ],
  }]);
}

export async function test_browser_cookie_discovery_bounds_the_whole_probe(): Promise<void> {
  let calls = 0;
  const warnings: string[] = [];
  const startedAt = Date.now();
  const result = await browserCookieCandidates("https://ontrack.example.edu", {
    timeoutMs: 10, platform: "linux",
    getCookies: async (options) => {
      calls += 1;
      assert.ok((options.timeoutMs ?? 0) <= 10);
      return new Promise(() => {});
    },
    onWarning: (warning) => warnings.push(warning),
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(result.length, 0);
  assert.equal(calls, 3, "browsers are probed concurrently within one shared deadline");
  assert.ok(elapsedMs < 200, `concurrent probe took too long: ${elapsedMs}ms`);
  assert.ok(warnings.some((warning) => warning.includes("TIMEOUT")));
}

export async function test_macos_serializes_chromium_probes_while_running_non_chromium_in_parallel(): Promise<void> {
  const active = new Set<string>();
  let chromiumOverlap = false;
  let nonChromiumOverlappedChrome = false;
  const order: string[] = [];
  await browserCookieCandidates("https://ontrack.example.edu", {
    platform: "darwin",
    getCookies: async (options) => {
      const browser = options.browsers?.[0] ?? "";
      order.push(`start:${browser}`);
      if ((browser === "chrome" || browser === "edge") && (active.has("chrome") || active.has("edge"))) {
        chromiumOverlap = true;
      }
      if ((browser === "firefox" || browser === "safari") && active.has("chrome")) {
        nonChromiumOverlappedChrome = true;
      }
      active.add(browser);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active.delete(browser);
      order.push(`end:${browser}`);
      return { cookies: [], warnings: [] };
    },
  });
  assert.equal(chromiumOverlap, false, "Chrome and Edge must not overlap on macOS");
  assert.equal(nonChromiumOverlappedChrome, true, "Firefox/Safari should run concurrently with Chrome on macOS");
  assert.ok(order.indexOf("end:chrome") < order.indexOf("start:edge"), "Edge must start only after Chrome completes");
}

export async function test_losing_probe_rejection_after_timeout_does_not_emit_unhandled_rejection(): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    await browserCookieCandidates("https://ontrack.example.edu", {
      platform: "linux",
      timeoutMs: 10,
      getCookies: () => new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error("late probe rejection")), 30);
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}

export async function test_macos_serializes_chromium_probes_across_concurrent_invocations(): Promise<void> {
  let activeChromium = 0;
  let peakChromium = 0;
  let chromiumRuns = 0;
  let slowFinish!: () => void;
  const slowGate = new Promise<void>((resolve) => { slowFinish = resolve; });
  let firstCallStarted = false;

  const extractor: CookieExtractor = async (options) => {
    const browser = options.browsers?.[0] ?? "";
    if (browser === "chrome" || browser === "edge") {
      activeChromium += 1;
      chromiumRuns += 1;
      peakChromium = Math.max(peakChromium, activeChromium);
      if (!firstCallStarted && browser === "chrome") {
        firstCallStarted = true;
        // Hold Chrome probe open past caller 1's timeout to verify later callers wait until extractor settles.
        await slowGate;
      } else {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      activeChromium -= 1;
    }
    return { cookies: [], warnings: [] };
  };

  const first = browserCookieCandidates("https://ontrack.example.edu", {
    platform: "darwin",
    timeoutMs: 25,
    getCookies: extractor,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const timedOutWaiter = browserCookieCandidates("https://ontrack.example.edu", {
    platform: "darwin",
    timeoutMs: 10,
    getCookies: extractor,
  });
  await Promise.all([first, timedOutWaiter]);
  // Even after a queued waiter times out, a third caller arriving while first's extractor is still
  // running must stay serialized behind the held slot.
  const third = browserCookieCandidates("https://ontrack.example.edu", {
    platform: "darwin",
    timeoutMs: 500,
    getCookies: extractor,
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  slowFinish();
  await third;
  assert.equal(peakChromium, 1, "concurrent browserCookieCandidates calls must never overlap Chromium probes on macOS");
  assert.ok(chromiumRuns >= 3, `expected later caller to run after slot released, got ${chromiumRuns} Chromium probes`);
}
