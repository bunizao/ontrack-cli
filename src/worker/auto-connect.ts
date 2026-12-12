// Claude auto-connect (Enterprise Managed Auth): a Claude Team or Enterprise organization can
// connect its members to this Worker with no sign-in. Claude signs an identity assertion
// (an ID-JAG, typ `oauth-id-jag+jwt`) under the organization's own issuer URL and trades it at
// /token with the JWT bearer grant; the OAuth library checks signature, type, audience, client
// binding, resource, lifetime and replay, and this module decides which issuer and which person
// to trust.
//
// The Worker has one owner, so the trust policy is two values the owner sets as secrets:
// - AUTO_CONNECT_ISSUER: the Issuer URL Claude shows in the connector's Auto-connect setup,
//   https://identity.anthropic.com/issuers/<id>. Matched in full: issuers differ only by path.
// - AUTO_CONNECT_EMAIL: the address of the owner's Claude account. Every member of that
//   organization can get an assertion, so the email is what limits it to the owner.
// With either unset the grant is neither accepted nor advertised.
//
// https://claude.com/docs/connectors/building/enterprise-managed-auth

import type { EmaOptions, EmaTrustedIssuer } from "@cloudflare/workers-oauth-provider";

export const CLAUDE_ISSUER_HOST = "identity.anthropic.com";
const KEY_CACHE_MS = 5 * 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 5_000;

export interface AutoConnectEnv {
  AUTO_CONNECT_ISSUER?: string;
  AUTO_CONNECT_EMAIL?: string;
}

export interface AutoConnectPolicy {
  readonly issuer: string;
  readonly email: string;
}

/** The trust policy from env, or null when auto-connect is off or misconfigured. */
export function autoConnectPolicy(env: AutoConnectEnv): AutoConnectPolicy | null {
  const issuer = env.AUTO_CONNECT_ISSUER?.trim() ?? "";
  const email = env.AUTO_CONNECT_EMAIL?.trim() ?? "";
  if (!issuer || !email || !isClaudeIssuer(issuer) || !email.includes("@")) return null;
  return { issuer, email };
}

/** https://identity.anthropic.com/issuers/<id>, exactly: no port, query, fragment or trailing slash. */
export function isClaudeIssuer(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.host === CLAUDE_ISSUER_HOST &&
    /^\/issuers\/[A-Za-z0-9_-]+$/u.test(url.pathname) &&
    !url.search &&
    !url.hash &&
    url.href === value
  );
}

/** Whole-address match, case-insensitive; dots and plus tags count. */
export function sameEmail(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

const keyCache = new Map<string, { trusted: EmaTrustedIssuer; until: number }>();

/**
 * The issuer's key set location, read from `<iss>/.well-known/openid-configuration`. A Claude
 * issuer's document is not a full OpenID configuration, so only `issuer` and `jwks_uri` are read.
 * Never from the assertion header: the key URL there is attacker-chosen.
 */
export async function discoverIssuer(issuer: string, fetcher: Fetcher = fetch, now = Date.now()): Promise<EmaTrustedIssuer | null> {
  const cached = keyCache.get(issuer);
  if (cached && cached.until > now) return cached.trusted;
  let document: { issuer?: unknown; jwks_uri?: unknown };
  try {
    const response = await fetcher(`${issuer}/.well-known/openid-configuration`, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    document = (await response.json()) as typeof document;
  } catch {
    return null;
  }
  if (document.issuer !== issuer || typeof document.jwks_uri !== "string") return null;
  let jwks: URL;
  try {
    jwks = new URL(document.jwks_uri);
  } catch {
    return null;
  }
  if (jwks.protocol !== "https:") return null;
  const trusted: EmaTrustedIssuer = { issuer, jwksUri: jwks.href, algorithms: ["ES256", "RS256"] };
  keyCache.set(issuer, { trusted, until: now + KEY_CACHE_MS });
  return trusted;
}

export function clearAutoConnectCache(): void {
  keyCache.clear();
}

export interface AutoConnectGrant<Props> {
  /** The grant's user id; must not contain ':'. */
  readonly userId: string;
  readonly scope: string[];
  readonly props: Props;
  readonly accessTokenTTL: number;
}

/**
 * The `enterpriseManagedAuthorization` option for OAuthProvider, or undefined when auto-connect
 * is off. `grant` builds what the access token carries once issuer and email both match.
 */
export function autoConnectOption<Env, Props>(
  policy: AutoConnectPolicy | null,
  grant: () => AutoConnectGrant<Props>,
  fetcher?: Fetcher,
): EmaOptions<Env> | undefined {
  if (!policy) return undefined;
  return {
    trustedIssuers: async ({ iss }) => (iss === policy.issuer ? discoverIssuer(iss, fetcher) : null),
    mapClaims: async ({ claims }) => {
      if (claims.iss !== policy.issuer) return null;
      if (typeof claims.email !== "string" || !sameEmail(claims.email, policy.email)) return null;
      const issued = grant();
      return {
        userId: issued.userId,
        scope: issued.scope,
        metadata: { via: "auto-connect" },
        props: issued.props,
        accessTokenTTL: issued.accessTokenTTL,
      };
    },
    // Claude registers through its Client ID Metadata Document, which is a public client (no
    // secret). Trust then rests on the signed, single-use, client- and audience-bound assertion
    // from the one issuer the owner configured, plus the email match above.
    allowPublicClients: true,
  };
}
