import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OnTrackService } from "../src/application-core.js";
import { diagnoseAuth } from "../src/doctor.js";
import { CliError } from "../src/errors.js";
import { HttpClient } from "../src/http.js";
import { OnTrackClient } from "../src/ontrack.js";
import { writeSessionCache } from "../src/session-cache.js";
import { createClock } from "../src/time.js";

export async function test_doctor_reports_encryption_and_renewal_without_credentials(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-doctor-"));
  const sessionFile = join(directory, "session.json");
  const key = { encryptionKey: async () => Buffer.alloc(32, 7) };
  try {
    await writeSessionCache(sessionFile, {
      base_url: "https://school.example.edu", username: "alice", access_token: "private-access",
      auth_token_expiry: "2030-01-01T00:00:00Z", provenance: "browser",
      refresh_cookies: [{ name: "refresh_token", value: "private-refresh", domain: "school.example.edu" }],
    }, key);
    const report = await diagnoseAuth({
      ...key, baseUrl: "https://school.example.edu", sessionFile, env: {}, nodeVersion: "24.0.0",
      findBrowser: async () => ({ path: "/test/chrome", name: "Test Chrome" }),
      fetch: async () => Response.json({ method: "saml", redirect_to: "https://identity.example.edu/saml" }),
      liveCheck: async () => ({ projects: 2, unit_roles: 0, auth_token: "private-access" }),
      cookieProbe: async () => ({ profiles: 0, warnings: ["Browser data access is denied."] }),
    });
    const auth = report.auth as Record<string, unknown>;
    assert.equal(auth.cache_encrypted, true);
    assert.equal(auth.renewal, "refresh_cookie");
    assert.deepEqual(report.live_session, { authenticated: true, projects: 2, unit_roles: 0 });
    assert.doesNotMatch(JSON.stringify(report), /private-access|private-refresh|encrypted_session/);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function test_doctor_keeps_an_expired_session_failure_actionable(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-doctor-empty-"));
  try {
    const report = await diagnoseAuth({
      baseUrl: "https://school.example.edu", sessionFile: join(directory, "missing.json"), env: {}, nodeVersion: "24.0.0",
      findBrowser: async () => null,
      fetch: async () => new Response(null, { status: 503 }),
      liveCheck: async () => { throw new CliError("auth", "Session expired."); },
    });
    assert.equal((report.site as { reachable: boolean }).reachable, false);
    assert.equal((report.live_session as { authenticated: boolean }).authenticated, false);
    assert.match(String(report.recovery), /discovery is unavailable/u);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function test_doctor_points_okta_sessions_at_renewal_or_okta_sign_in(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-doctor-okta-"));
  const sessionFile = join(directory, "session.json");
  const key = { encryptionKey: async () => Buffer.alloc(32, 7) };
  const diagnose = () => diagnoseAuth({
    ...key, baseUrl: "https://school.example.edu", sessionFile, env: {}, nodeVersion: "24.0.0",
    findBrowser: async () => ({ path: "/test/chrome", name: "Test Chrome" }),
    fetch: async () => Response.json({ method: "saml", redirect_to: "https://identity.example.edu/saml" }),
  });
  const session = {
    base_url: "https://school.example.edu", username: "alice", access_token: "private-access",
    auth_token_expiry: "2030-01-01T00:00:00Z", provenance: "okta",
  };
  try {
    await writeSessionCache(sessionFile, { ...session, okta: { secrets: "a".repeat(64), failures: 0 } }, key);
    assert.match(String((await diagnose()).recovery), /auth renew/u);
    await writeSessionCache(sessionFile, { ...session, okta: { secrets: "a".repeat(64), failures: 0, blocked: "passcode_rejected" } }, key);
    assert.match(String((await diagnose()).recovery), /passcode_rejected.*auth login --okta/u);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function test_doctor_runs_independent_checks_concurrently(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-doctor-par-"));
  let active = 0;
  let peak = 0;
  const track = async <T>(result: T): Promise<T> => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
    return result;
  };
  try {
    const report = await diagnoseAuth({
      baseUrl: "https://school.example.edu",
      sessionFile: join(directory, "missing.json"),
      env: {},
      nodeVersion: "24.0.0",
      findBrowser: () => track({ path: "/test/chrome", name: "Test Chrome" }),
      fetch: () => track(Response.json({ method: "saml" })),
      liveCheck: () => track({ projects: 1, unit_roles: 0 }),
      cookieProbe: () => track({ profiles: 1, warnings: [] }),
    });
    assert.equal((report.site as { reachable: boolean }).reachable, true);
    assert.ok(peak >= 3, `expected doctor checks to run concurrently, saw peak ${peak}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function test_reused_service_auth_check_detects_revoked_session_live(): Promise<void> {
  let revoked = false;
  let projectHits = 0;
  let roleHits = 0;
  const http = new HttpClient({
    baseUrl: "https://school.example.edu",
    credentials: { username: "student", accessToken: "live-token" },
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/auth/method") return Response.json({ method: "saml" });
      if (revoked) return Response.json({ error: "revoked" }, { status: 401 });
      if (url.pathname === "/api/projects") {
        projectHits += 1;
        return Response.json([{ id: 5183, unit: { id: 15, code: "FIT1061", name: "AI", active: true } }]);
      }
      if (url.pathname === "/api/unit_roles") {
        roleHits += 1;
        return Response.json([]);
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  const service = new OnTrackService(
    { current: { baseUrl: "https://school.example.edu", username: "student" } },
    new OnTrackClient(http),
    createClock("2026-07-26T12:00:00Z"),
  );

  // First authCheck succeeds and settles memoized slots.
  const first = await service.authCheck() as { projects: number };
  assert.equal(first.projects, 1);
  assert.equal(projectHits, 1);
  assert.equal(roleHits, 1);

  // Session is revoked upstream: a second authCheck on the SAME reused service MUST hit live and fail with auth error.
  revoked = true;
  await assert.rejects(
    service.authCheck(),
    (error) => error instanceof CliError && error.category === "auth",
  );
}
