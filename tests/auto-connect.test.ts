import assert from "node:assert/strict";

import { autoConnectOption, autoConnectPolicy, clearAutoConnectCache, discoverIssuer, isClaudeIssuer } from "../src/worker/auto-connect.js";

// The OAuth library (signature, typ, aud, client, resource, lifetime, replay) imports
// cloudflare:workers and cannot load in this harness; these cover the trust policy this repo adds.

const ISSUER = "https://identity.anthropic.com/issuers/org-abc";
const OTHER_ISSUER = "https://identity.anthropic.com/issuers/org-abcd";
const JWKS_URI = `${ISSUER}/jwks`;

function discovery(document: unknown, status = 200): (input: string) => Promise<Response> {
  return async (input) => {
    assert.equal(input, `${ISSUER}/.well-known/openid-configuration`);
    return Response.json(document, { status });
  };
}

function option(email = "Owner@Example.com") {
  const policy = autoConnectPolicy({ AUTO_CONNECT_ISSUER: ISSUER, AUTO_CONNECT_EMAIL: email });
  const built = autoConnectOption<unknown, { subject: string }>(
    policy,
    () => ({ userId: "owner", scope: ["ontrack"], props: { subject: "owner" }, accessTokenTTL: 3600 }),
    discovery({ issuer: ISSUER, jwks_uri: JWKS_URI }),
  );
  assert.ok(built);
  return built;
}

function claims(overrides: Record<string, unknown> = {}) {
  return { iss: ISSUER, sub: "opaque", email: "owner@example.com", aud: "x", client_id: "c", resource: "r", jti: "j", iat: 0, exp: 1, ...overrides };
}

const mapInput = (overrides: Record<string, unknown> = {}) =>
  ({ claims: claims(overrides), clientInfo: {}, resource: "r", requestedScope: [], request: new Request("https://x"), env: {} }) as never;

export async function test_auto_connect_accepts_only_an_exact_claude_issuer(): Promise<void> {
  assert.equal(isClaudeIssuer(ISSUER), true);
  assert.equal(isClaudeIssuer(`${ISSUER}/`), false);
  assert.equal(isClaudeIssuer("http://identity.anthropic.com/issuers/org-abc"), false);
  assert.equal(isClaudeIssuer("https://identity.anthropic.com.evil.example/issuers/org-abc"), false);
  assert.equal(isClaudeIssuer(`${ISSUER}?x=1`), false);
  assert.equal(isClaudeIssuer("https://identity.anthropic.com/other/org-abc"), false);
}

export async function test_auto_connect_is_off_without_both_secrets(): Promise<void> {
  assert.equal(autoConnectPolicy({}), null);
  assert.equal(autoConnectPolicy({ AUTO_CONNECT_ISSUER: ISSUER }), null);
  assert.equal(autoConnectPolicy({ AUTO_CONNECT_EMAIL: "owner@example.com" }), null);
  assert.equal(autoConnectPolicy({ AUTO_CONNECT_ISSUER: "https://idp.example.com", AUTO_CONNECT_EMAIL: "owner@example.com" }), null);
  assert.equal(autoConnectOption(null, () => { throw new Error("unused"); }), undefined);
}

export async function test_auto_connect_trusts_only_the_configured_issuer(): Promise<void> {
  clearAutoConnectCache();
  const built = option();
  const input = (iss: string) => ({ iss, env: {}, request: new Request("https://x"), clientInfo: {} }) as never;
  assert.deepEqual(await built.trustedIssuers(input(ISSUER)), { issuer: ISSUER, jwksUri: JWKS_URI, algorithms: ["ES256", "RS256"] });
  assert.equal(await built.trustedIssuers(input(OTHER_ISSUER)), null);
}

export async function test_auto_connect_maps_only_the_owner_email(): Promise<void> {
  const built = option();
  const granted = await built.mapClaims(mapInput());
  assert.deepEqual(granted?.props, { subject: "owner" });
  assert.equal(granted?.userId, "owner");
  assert.equal(await built.mapClaims(mapInput({ email: "classmate@example.com" })), null);
  assert.equal(await built.mapClaims(mapInput({ email: undefined })), null);
  assert.equal(await built.mapClaims(mapInput({ iss: OTHER_ISSUER })), null);
  // Plus tags are part of the address.
  assert.equal(await built.mapClaims(mapInput({ email: "owner+x@example.com" })), null);
}

export async function test_auto_connect_discovery_rejects_a_mismatched_or_insecure_document(): Promise<void> {
  clearAutoConnectCache();
  assert.equal(await discoverIssuer(ISSUER, discovery({ issuer: OTHER_ISSUER, jwks_uri: JWKS_URI })), null);
  assert.equal(await discoverIssuer(ISSUER, discovery({ issuer: ISSUER, jwks_uri: "http://identity.anthropic.com/jwks" })), null);
  assert.equal(await discoverIssuer(ISSUER, discovery({}, 500)), null);
  assert.equal(await discoverIssuer(ISSUER, async () => { throw new Error("offline"); }), null);
}
