import OAuthProvider, {
  AuthorizationError,
  getOAuthApi,
  type OAuthHelpers,
  type OAuthProviderOptions,
} from "@cloudflare/workers-oauth-provider";
import { CONSENT_HEADERS, consentPage, messagePage } from "@bunizao/cli-kit/consent";
import { siteIcon } from "@bunizao/cli-kit/site-icon";
import { DurableObject } from "cloudflare:workers";

import packageJson from "../../package.json" with { type: "json" };
import { OnTrackService } from "../application-core.js";
import { CliError, errorCategories, type ErrorCategory } from "../errors.js";
import { HttpClient } from "../http.js";
import { oktaCredentialsFrom } from "../okta-renewal.js";
import { OnTrackClient } from "../ontrack.js";
import { SessionKeeper, type KeeperRecord, type KeeperStatus, type KeptCredentials } from "../session-keeper.js";
import { CivilDate, Instant, type Clock } from "../time.js";
import { safeUserView } from "../user.js";
import { consumePairing, openPairing, type PairingRecord, type PairingResult, type PairingStore } from "./pairing.js";
import {
  cacheNamespace,
  CachedWorkerService,
  WorkerReadCache,
  type WaitUntil,
  type WorkerEpochCoordinator,
} from "./cache.js";
import { type AutoConnectEnv, autoConnectOption, autoConnectPolicy } from "./auto-connect.js";
import { handleStatelessMcpRequest } from "./tools.js";

const workerCache = new WorkerReadCache();
const ICON_CACHE_ORIGIN = "https://ontrack-mcp-cache.internal/v1/site-icon/";
const ICON_EDGE_TTL_S = 24 * 60 * 60;
const ICON_TIMEOUT_MS = 1_500;

// The remote MCP Worker. One owner, one OnTrack session:
// - SessionBroker, a Durable Object named "owner", holds the session and renews it
//   (src/session-keeper.ts), on demand and from its alarm;
// - /mcp serves the tools, behind OAuth for connectors or the OWNER_TOKEN bearer;
// - /authorize approves a connector with a one-time pairing code (src/worker/pairing.ts);
// - /pair opens a pairing window and /status reports the session's expiries, both for
//   `ontrack mcp` behind the OWNER_TOKEN bearer.

export interface Env extends AutoConnectEnv {
  readonly SESSION_BROKER: DurableObjectNamespace<SessionBroker>;
  readonly OAUTH_KV: KVNamespace;
  readonly ONTRACK_ORIGIN: string;
  /** IANA zone for "today" in due dates, e.g. Australia/Melbourne. Workers run in UTC. */
  readonly TIME_ZONE: string;
  /** Workers AI; absent on a Worker deployed before task_sheet. */
  readonly AI?: Ai;
  readonly OWNER_TOKEN: string;
  readonly OKTA_USERNAME?: string;
  readonly OKTA_PASSWORD?: string;
  readonly OKTA_TOTP_SECRET?: string;
}

const RECORD_KEY = "record";
const PAIRING_KEY = "pairing";
const CACHE_EPOCH_KEY = "cache_epoch";
const OWNER = "owner";
const MCP_PATH = "/mcp";
const SCOPE = "ontrack";
const MAX_REGISTERED_CLIENTS = 20;

/** CliError does not survive Durable Object RPC, so failures cross it as data. */
type BrokerResult =
  | { readonly ok: true; readonly credentials: KeptCredentials; readonly cacheEpoch: number }
  | { readonly ok: false; readonly category: ErrorCategory; readonly message: string; readonly hint: string | null };

export class SessionBroker extends DurableObject<Env> {
  private readonly keeper: SessionKeeper;
  private readonly pairing: PairingStore;
  private readonly storage: DurableObjectStorage;
  private cachedEpoch: number | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const storage = ctx.storage;
    this.storage = storage;
    this.pairing = {
      get: () => storage.get<PairingRecord>(PAIRING_KEY),
      put: (record) => storage.put(PAIRING_KEY, record),
      delete: async () => { await storage.delete(PAIRING_KEY); },
    };
    this.keeper = new SessionKeeper({
      baseUrl: env.ONTRACK_ORIGIN,
      okta: oktaCredentialsFrom(env as unknown as Record<string, string | undefined>),
      storage: {
        read: () => storage.get<KeeperRecord>(RECORD_KEY),
        write: (record) => storage.put(RECORD_KEY, record),
        setAlarm: (at) => (at === null ? storage.deleteAlarm() : storage.setAlarm(at)),
      },
    });
  }

  async cacheEpoch(): Promise<number> {
    if (this.cachedEpoch === undefined) {
      this.cachedEpoch = (await this.storage.get<number>(CACHE_EPOCH_KEY)) ?? 0;
    }
    return this.cachedEpoch;
  }

  async bumpCacheEpoch(): Promise<number> {
    const next = (await this.cacheEpoch()) + 1;
    await this.storage.put(CACHE_EPOCH_KEY, next);
    this.cachedEpoch = next;
    return next;
  }

  async credentials(rejected?: string): Promise<BrokerResult> {
    try {
      const before = await this.storage.get<KeeperRecord>(RECORD_KEY);
      const kept = await this.keeper.credentials(rejected);
      let epoch = await this.cacheEpoch();
      if (before?.session?.username && before.session.username !== kept.username) {
        epoch = await this.bumpCacheEpoch();
      }
      return { ok: true, credentials: kept, cacheEpoch: epoch };
    } catch (error) {
      if (error instanceof CliError) {
        return { ok: false, category: error.category, message: error.message, hint: error.hint ?? null };
      }
      throw error;
    }
  }

  async status(): Promise<KeeperStatus> {
    return this.keeper.status();
  }

  // One object, so a code's attempts are counted without races.
  async openPairing(): Promise<{ code: string; expires_at: string }> {
    return openPairing(this.pairing);
  }

  async consumePairing(code: string): Promise<PairingResult> {
    return consumePairing(this.pairing, code);
  }

  override async alarm(): Promise<void> {
    const before = await this.storage.get<KeeperRecord>(RECORD_KEY);
    await this.keeper.alarm();
    const after = await this.storage.get<KeeperRecord>(RECORD_KEY);
    if (before?.session?.username && after?.session?.username && before.session.username !== after.session.username) {
      await this.bumpCacheEpoch();
    }
  }
}

function broker(env: Env): DurableObjectStub<SessionBroker> {
  return env.SESSION_BROKER.get(env.SESSION_BROKER.idFromName(OWNER));
}

async function credentials(
  env: Env,
  rejected?: string,
): Promise<{ readonly credentials: KeptCredentials; readonly cacheEpoch: number }> {
  // The RPC stub types `user`'s unknown values as unserializable; the value is plain JSON.
  const result = await broker(env).credentials(rejected) as unknown as BrokerResult;
  if (result.ok) return { credentials: result.credentials, cacheEpoch: result.cacheEpoch };
  const category = errorCategories.includes(result.category) ? result.category : "auth";
  throw new CliError(category, result.message, undefined, result.hint ?? undefined);
}

function clock(timeZone: string): Clock {
  const now = new Date();
  // en-CA formats as YYYY-MM-DD.
  const today = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return { now: Instant.parse(now.toISOString()), today: CivilDate.parse(today) };
}

async function service(env: Env, waitUntil?: WaitUntil): Promise<OnTrackService> {
  const stub = broker(env);
  const { credentials: kept, cacheEpoch } = await credentials(env);
  const namespace = await cacheNamespace(env.ONTRACK_ORIGIN, kept.username, env.OWNER_TOKEN, cacheEpoch);
  const epochCoordinator: WorkerEpochCoordinator = {
    epoch: cacheEpoch,
    readEpoch: () => stub.cacheEpoch(),
    bumpEpoch: () => stub.bumpCacheEpoch(),
  };
  const sessionState = {
    current: {
      baseUrl: env.ONTRACK_ORIGIN,
      username: kept.username,
      user: kept.user ? safeUserView(kept.user, kept.username) : undefined,
    },
  };
  const http = new HttpClient({
    baseUrl: env.ONTRACK_ORIGIN,
    credentials: kept,
    refresh: async (_signal, rejected) => {
      const { credentials: renewed } = await credentials(env, rejected.accessToken);
      if (renewed.username !== sessionState.current.username) {
        workerCache.invalidateNamespace(namespace, waitUntil);
        await stub.bumpCacheEpoch().catch(() => undefined);
        throw new CliError(
          "auth",
          `The OnTrack account changed from ${sessionState.current.username} to ${renewed.username} during session renewal.`,
          undefined,
          "Retry the request to use the renewed account.",
        );
      }
      workerCache.invalidateProjects(namespace);
      return renewed;
    },
  });
  return new CachedWorkerService(
    sessionState,
    new OnTrackClient(http),
    clock(env.TIME_ZONE),
    workerCache,
    namespace,
    waitUntil,
    epochCoordinator,
  );
}

async function cachedSiteIcon(origin: string, waitUntil?: WaitUntil): Promise<string | undefined> {
  const edge = (globalThis as unknown as { readonly caches?: { readonly default?: { match(req: string): Promise<Response | undefined>; put(req: string, res: Response): Promise<void> } } }).caches?.default;
  const cacheUrl = `${ICON_CACHE_ORIGIN}${encodeURIComponent(origin)}`;
  if (edge) {
    try {
      const hit = await edge.match(cacheUrl);
      if (hit?.ok) {
        const text = await hit.text();
        return text || undefined;
      }
    } catch { /* fall through to live icon lookup */ }
  }
  const icon = await siteIcon(origin, { timeoutMs: ICON_TIMEOUT_MS }).catch(() => undefined);
  if (edge && icon) {
    const put = edge.put(cacheUrl, new Response(icon, {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": `public, max-age=${ICON_EDGE_TTL_S}` },
    })).catch(() => undefined);
    if (waitUntil) waitUntil(put);
  }
  return icon;
}

async function handleMcp(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const waitUntil: WaitUntil | undefined = ctx ? (promise) => ctx.waitUntil(promise) : undefined;
  return handleStatelessMcpRequest(request, {
    version: packageJson.version,
    service: () => service(env, waitUntil),
    status: () => broker(env).status(),
    ai: env.AI,
    cache: workerCache,
    waitUntil,
  });
}

async function handleOther(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const helpers = (env as unknown as { OAUTH_PROVIDER: OAuthHelpers }).OAUTH_PROVIDER;
  const waitUntil: WaitUntil | undefined = ctx ? (promise) => ctx.waitUntil(promise) : undefined;
  if (url.pathname === "/authorize") return handleAuthorize(request, env, helpers, waitUntil);
  if (url.pathname === "/pair" && request.method === "POST") {
    if (!bearerAuthorized(request.headers.get("authorization"), env.OWNER_TOKEN)) {
      return Response.json({ error: "unauthorized" }, { status: 401, headers: { "cache-control": "no-store" } });
    }
    return Response.json(await broker(env).openPairing(), { headers: { "cache-control": "no-store" } });
  }
  if (url.pathname === "/status" && request.method === "GET") {
    if (!bearerAuthorized(request.headers.get("authorization"), env.OWNER_TOKEN)) {
      return Response.json({ error: "unauthorized" }, { status: 401, headers: { "cache-control": "no-store" } });
    }
    return Response.json({ version: packageJson.version, session: await broker(env).status() }, { headers: { "cache-control": "no-store" } });
  }
  if (url.pathname === "/" && request.method === "GET") {
    const etag = `"ontrack-mcp-${packageJson.version}"`;
    if (request.headers.get("if-none-match") === etag) {
      return new Response(null, { status: 304, headers: { etag, "cache-control": "public, max-age=300" } });
    }
    return new Response(`ontrack MCP ${packageJson.version}. Add ${url.origin}${MCP_PATH} as a connector.\n`, {
      headers: { "content-type": "text/plain; charset=utf-8", etag, "cache-control": "public, max-age=300" },
    });
  }
  return Response.json({ error: "not_found" }, { status: 404 });
}

function oauthProvider(env: Env, origin: string): OAuthProvider<Env> {
  const resource = new URL(MCP_PATH, origin).toString();
  const options: OAuthProviderOptions<Env> = {
    apiRoute: resource,
    apiHandler: { fetch: handleMcp },
    defaultHandler: { fetch: handleOther },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: [SCOPE],
    accessTokenTTL: 60 * 60,
    refreshTokenTTL: 30 * 24 * 60 * 60,
    // An https client_id resolves to its metadata document; the
    // global_fetch_strictly_public flag keeps that fetch off private addresses.
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: { resource, resource_name: "ontrack", scopes_supported: [SCOPE] },
    // Claude Code and scripts use OWNER_TOKEN as a static bearer.
    resolveExternalToken: async ({ token, env: requestEnv }) => {
      if (!requestEnv.OWNER_TOKEN || !constantTimeEqual(token, requestEnv.OWNER_TOKEN)) return null;
      return { props: { subject: OWNER }, audience: resource };
    },
  };
  // Claude auto-connect (auto-connect.ts): on once AUTO_CONNECT_ISSUER and AUTO_CONNECT_EMAIL are set.
  const autoConnect = autoConnectOption<Env, { subject: string }>(autoConnectPolicy(env), () => ({
    userId: OWNER,
    scope: [SCOPE],
    props: { subject: OWNER },
    accessTokenTTL: 60 * 60,
  }));
  if (autoConnect) options.enterpriseManagedAuthorization = autoConnect;
  // Registration is open by design (RFC 7591), so cap what an anonymous caller can fill KV with.
  options.clientRegistrationCallback = async () => {
    const clients = await getOAuthApi(options, env).listClients({ limit: MAX_REGISTERED_CLIENTS });
    if (clients.items.length < MAX_REGISTERED_CLIENTS) return;
    return { code: "invalid_client_metadata", description: `At most ${MAX_REGISTERED_CLIENTS} OAuth clients may register.`, status: 400 };
  };
  return new OAuthProvider(options);
}

const ACCESS = [
  "See your units, tasks, due dates and task sheets",
  "Read your tutors' comments, which marks them read, as the website does",
];
const LIMITS = ["Submit work, change a task's status or message your tutor"];
const PAIRING_HINT = "Each code works once, for 10 minutes. Get one on the computer you deployed from: `ontrack mcp pair`";

async function handleAuthorize(request: Request, env: Env, helpers: OAuthHelpers, waitUntil?: WaitUntil): Promise<Response> {
  if (request.method === "GET") return consent(request, env, helpers, undefined, waitUntil);
  if (request.method !== "POST") return new Response("Method not allowed.", { status: 405, headers: { allow: "GET, POST" } });
  if (request.headers.get("origin") !== new URL(request.url).origin) {
    return new Response("Invalid request origin.", { status: 403 });
  }
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  try {
    if (form.get("decision") !== "approve") {
      const denied = await helpers.denyConsent(request, handle);
      return redirect(denied.redirectTo, denied.headers);
    }
    // The handle is checked (and spent) first, so only a real consent form can use up pairing tries.
    const approved = await helpers.approveConsent(request, handle, { scope: [SCOPE] });
    const paired = await broker(env).consumePairing(String(form.get("pairing_code") ?? ""));
    if (!paired.ok) {
      // Show the page again for the same request, with a fresh consent handle.
      const again = new Request(new URL(`/authorize${String(form.get("request") ?? "")}`, request.url), { headers: request.headers });
      return consent(again, env, helpers, paired.attemptsLeft > 0
        ? `That code didn't match. ${paired.attemptsLeft} ${paired.attemptsLeft === 1 ? "try" : "tries"} left.`
        : "That code has expired or was used up. Get a new one: `ontrack mcp pair`", waitUntil);
    }
    const client = await helpers.lookupClient(approved.request.clientId);
    const { redirectTo } = await helpers.completeAuthorization({
      request: approved.request,
      userId: OWNER,
      metadata: { clientName: client?.clientName?.trim() || approved.request.clientId },
      scope: approved.request.scope,
      props: { subject: OWNER },
    });
    return redirect(redirectTo, approved.headers);
  } catch (error) {
    if (error instanceof AuthorizationError) return html(messagePage("Cannot connect", error.message), 400);
    throw error;
  }
}

async function consent(request: Request, env: Env, helpers: OAuthHelpers, error?: string, waitUntil?: WaitUntil): Promise<Response> {
  let authRequest;
  try {
    authRequest = await helpers.parseAuthRequest(request);
  } catch (failure) {
    // Never redirect: the redirect_uri is not validated against a client yet.
    return html(messagePage("Cannot connect", failure instanceof Error ? failure.message : "Invalid authorization request."), 400);
  }
  const [client, { handle, headers }, appIcon] = await Promise.all([
    helpers.lookupClient(authRequest.clientId),
    helpers.beginConsent(authRequest),
    cachedSiteIcon(env.ONTRACK_ORIGIN, waitUntil),
  ]);
  const page = consentPage({
    app: "OnTrack",
    ...(appIcon ? { appIcon } : {}),
    client: client?.clientName?.trim() || authRequest.clientId,
    redirectUri: authRequest.redirectUri,
    access: ACCESS,
    limits: LIMITS,
    action: "/authorize",
    fields: { handle, request: new URL(request.url).search },
    secret: { name: "pairing_code", label: "Pairing code", kind: "code", placeholder: "ABCD 2345", hint: PAIRING_HINT },
    ...(error ? { error } : {}),
  });
  return withHeaders(html(page, error ? 400 : 200), headers);
}

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: CONSENT_HEADERS });
}

/** Adds the library's consent cookie and clickjacking headers. */
function withHeaders(response: Response, extra: Headers): Response {
  const headers = new Headers(response.headers);
  for (const cookie of extra.getSetCookie()) headers.append("set-cookie", cookie);
  const frameOptions = extra.get("x-frame-options");
  if (frameOptions) headers.set("x-frame-options", frameOptions);
  return new Response(response.body, { status: response.status, headers });
}

function redirect(location: string, extra: Headers): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const cookie of extra.getSetCookie()) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}


function bearerAuthorized(header: string | null, token: string): boolean {
  return Boolean(token) && header?.startsWith("Bearer ") === true && constantTimeEqual(header.slice(7), token);
}


function constantTimeEqual(left: string, right: string): boolean {
  let difference = left.length ^ right.length;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

export default {
  async fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const response = await oauthProvider(env, url.origin).fetch(request, env, context);
    if (request.method === "GET" && response.status === 200 && url.pathname.startsWith("/.well-known/") && !response.headers.has("cache-control")) {
      const headers = new Headers(response.headers);
      headers.set("cache-control", "public, max-age=300");
      return new Response(response.body, { status: response.status, headers });
    }
    return response;
  },
} satisfies ExportedHandler<Env>;
