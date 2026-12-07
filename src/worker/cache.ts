import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { OnTrackService, type SessionState } from "../application-core.js";
import { decodeUnit, encodeUnit } from "../cache-codec.js";
import { splitAndCleanPages } from "../markdown-slice.js";
import type { OnTrackClient } from "../ontrack.js";
import type { Clock } from "../time.js";
import type { Project, ProjectSummary, TaskComment, Unit } from "../types.js";

// Bounded in-isolate + Cloudflare Cache API (`caches.default`) read cache for the
// remote MCP Worker. Caches only static semester metadata (`projects` list, `units`
// task definitions, and Workers AI `task_sheet` Markdown), keyed by
// SHA-256(baseUrl + "\0" + username + "\0" + ownerSecret + "\0e" + cacheEpoch)
// so entries survive access-token rotation and are immediately orphaned on principal
// changes across all isolates.
//
// Volatile per-project student state (`GET /api/projects/:id`, which carries live
// `task.status` and `num_new_comments`) and comment reads are NEVER cached across
// Worker MCP requests so concurrent isolates, late-committing timeouts, and OnTrack
// web UI updates always observe fresh task/chat state.
// Runtime-neutral (works in Workers and Node tests).

export const WORKER_PROJECTS_TTL_MS = 60 * 1_000;
export const WORKER_UNIT_TTL_MS = 10 * 60 * 1_000;
export const WORKER_SHEET_ISOLATE_TTL_MS = 30 * 60 * 1_000;
export const WORKER_UNIT_EDGE_TTL_S = 600;
export const WORKER_SHEET_EDGE_TTL_S = 12 * 60 * 60;
const MAX_ENTRIES_PER_BUCKET = 64;
const CACHE_ORIGIN = "https://ontrack-mcp-cache.internal";

const utf8Encoder = new TextEncoder();

export interface EdgeCacheLike {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
  delete?(request: string): Promise<boolean>;
}

export type WaitUntil = (promise: Promise<unknown>) => void;

export interface CachedWorkerSheet {
  readonly content: CallToolResult["content"];
  readonly markdown?: string | undefined;
  readonly pageTexts?: readonly string[] | undefined;
  readonly paginated?: boolean | undefined;
  readonly verifiedProjects: readonly number[];
}

interface TimedEntry<T> {
  readonly namespace: string;
  readonly expiresAt: number;
  readonly value: T;
}

function defaultEdgeCache(): EdgeCacheLike | undefined {
  const globalCaches = (globalThis as unknown as { readonly caches?: { readonly default?: EdgeCacheLike } }).caches;
  return globalCaches?.default;
}

export interface WorkerEpochCoordinator {
  /** Durable cache epoch bound to this request's namespace (e.g. from SessionBroker DO). */
  readonly epoch: number;
  /** Reads the latest durable cache epoch before populating isolate/edge cache entries. */
  readonly readEpoch?: () => Promise<number>;
  /** Advances the durable cache epoch on cross-isolate invalidations (e.g. principal change). */
  readonly bumpEpoch?: () => Promise<number>;
}

export async function cacheNamespace(
  baseUrl: string,
  username: string,
  ownerSecret: string,
  cacheEpoch = 0,
): Promise<string> {
  const input = `${baseUrl}\0${username}\0${ownerSecret}\0e${cacheEpoch}`;
  const digest = await crypto.subtle.digest("SHA-256", utf8Encoder.encode(input));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex}-e${cacheEpoch}`;
}

function putBounded<T>(map: Map<string, TimedEntry<T>>, key: string, entry: TimedEntry<T>): void {
  if (map.has(key)) map.delete(key);
  map.set(key, entry);
  while (map.size > MAX_ENTRIES_PER_BUCKET) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function getFresh<T>(map: Map<string, TimedEntry<T>>, key: string, now: number): T | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    map.delete(key);
    return undefined;
  }
  // Refresh LRU recency.
  map.delete(key);
  map.set(key, entry);
  return entry.value;
}

function deleteNamespaceEntries<T>(map: Map<string, TimedEntry<T>>, namespace: string): void {
  for (const [key, entry] of map) {
    if (entry.namespace === namespace) map.delete(key);
  }
}

export interface WorkerReadCacheOptions {
  readonly edgeCache?: EdgeCacheLike | undefined;
  readonly now?: () => number;
}

export class WorkerReadCache {
  readonly #projects = new Map<string, TimedEntry<ProjectSummary[]>>();
  readonly #units = new Map<string, TimedEntry<Unit>>();
  readonly #sheets = new Map<string, TimedEntry<CachedWorkerSheet>>();
  readonly #namespaceGenerations = new Map<string, number>();
  readonly #namespaceWriteGen = new Map<string, number>();
  readonly #trackedEdgeUrls = new Map<string, Set<string>>();
  readonly #edgeCache: EdgeCacheLike | undefined;
  readonly #now: () => number;
  #writeSeq = 0;

  constructor(options: WorkerReadCacheOptions = {}) {
    this.#edgeCache = options.edgeCache;
    this.#now = options.now ?? Date.now;
  }

  private edge(): EdgeCacheLike | undefined {
    return this.#edgeCache ?? defaultEdgeCache();
  }

  namespaceGeneration(namespace: string): number {
    return this.#namespaceGenerations.get(namespace) ?? 0;
  }

  projectsGeneration(namespace: string): number {
    return this.#namespaceWriteGen.get(namespace) ?? 0;
  }

  private edgeUnitUrl(namespace: string, unitId: number): string {
    const gen = this.namespaceGeneration(namespace);
    return gen > 0
      ? `${CACHE_ORIGIN}/v1/units/${namespace}/g${gen}/${unitId}`
      : `${CACHE_ORIGIN}/v1/units/${namespace}/${unitId}`;
  }

  private edgeSheetUrl(namespace: string, unitId: number, taskDefinitionId: number): string {
    const gen = this.namespaceGeneration(namespace);
    return gen > 0
      ? `${CACHE_ORIGIN}/v1/sheets/${namespace}/g${gen}/${unitId}/${taskDefinitionId}`
      : `${CACHE_ORIGIN}/v1/sheets/${namespace}/${unitId}/${taskDefinitionId}`;
  }

  private trackEdgeUrl(namespace: string, url: string): void {
    let urls = this.#trackedEdgeUrls.get(namespace);
    if (!urls) {
      urls = new Set<string>();
      this.#trackedEdgeUrls.set(namespace, urls);
    }
    urls.add(url);
  }

  getProjects(namespace: string, includeInactive: boolean): ProjectSummary[] | undefined {
    return getFresh(this.#projects, `${namespace}:${includeInactive ? "1" : "0"}`, this.#now());
  }

  setProjects(namespace: string, includeInactive: boolean, projects: ProjectSummary[], expectedGeneration?: number): void {
    if (expectedGeneration !== undefined && this.projectsGeneration(namespace) !== expectedGeneration) return;
    const now = this.#now();
    putBounded(this.#projects, `${namespace}:${includeInactive ? "1" : "0"}`, {
      namespace,
      expiresAt: now + WORKER_PROJECTS_TTL_MS,
      value: projects,
    });
  }

  knownUnitId(namespace: string, projectId: number): number | undefined {
    const now = this.#now();
    for (const includeInactive of [false, true]) {
      const list = getFresh(this.#projects, `${namespace}:${includeInactive ? "1" : "0"}`, now);
      const found = list?.find((project) => project.id === projectId);
      if (found) return found.unit.id;
    }
    return undefined;
  }

  invalidateProjects(namespace: string): void {
    this.#writeSeq += 1;
    this.#namespaceWriteGen.set(namespace, this.#writeSeq);
    deleteNamespaceEntries(this.#projects, namespace);
  }

  async getUnit(namespace: string, unitId: number): Promise<Unit | undefined> {
    const key = `${namespace}:${unitId}`;
    const now = this.#now();
    const memory = getFresh(this.#units, key, now);
    if (memory) return memory;
    const edge = this.edge();
    if (!edge) return undefined;
    const gen = this.namespaceGeneration(namespace);
    const url = this.edgeUnitUrl(namespace, unitId);
    try {
      const response = await edge.match(url);
      if (!response?.ok) return undefined;
      const unit = decodeUnit(await response.json());
      if (!unit || this.namespaceGeneration(namespace) !== gen) return undefined;
      this.trackEdgeUrl(namespace, url);
      putBounded(this.#units, key, { namespace, expiresAt: now + WORKER_UNIT_TTL_MS, value: unit });
      return unit;
    } catch {
      return undefined;
    }
  }

  setUnit(namespace: string, unit: Unit, waitUntil?: WaitUntil, expectedNamespaceGen?: number): void {
    const gen = this.namespaceGeneration(namespace);
    if (expectedNamespaceGen !== undefined && gen !== expectedNamespaceGen) return;
    const now = this.#now();
    putBounded(this.#units, `${namespace}:${unit.id}`, {
      namespace,
      expiresAt: now + WORKER_UNIT_TTL_MS,
      value: unit,
    });
    const edge = this.edge();
    if (!edge) return;
    const url = this.edgeUnitUrl(namespace, unit.id);
    this.trackEdgeUrl(namespace, url);
    const write = edge.put(
      url,
      new Response(JSON.stringify(encodeUnit(unit)), {
        headers: {
          "content-type": "application/json",
          "cache-control": `public, max-age=${WORKER_UNIT_EDGE_TTL_S}`,
        },
      }),
    ).catch(() => undefined);
    if (waitUntil) waitUntil(write);
  }

  async getTaskSheet(namespace: string, unitId: number, taskDefinitionId: number): Promise<CachedWorkerSheet | undefined> {
    const key = `${namespace}:${unitId}:${taskDefinitionId}`;
    const now = this.#now();
    const memory = getFresh(this.#sheets, key, now);
    if (memory) return memory;
    const edge = this.edge();
    if (!edge) return undefined;
    const gen = this.namespaceGeneration(namespace);
    const url = this.edgeSheetUrl(namespace, unitId, taskDefinitionId);
    try {
      const response = await edge.match(url);
      if (!response?.ok) return undefined;
      const parsed = await response.json() as {
        readonly content?: unknown;
        readonly markdown?: unknown;
        readonly pageTexts?: unknown;
        readonly paginated?: unknown;
        readonly verifiedProjects?: unknown;
      };
      if (!Array.isArray(parsed?.content) || this.namespaceGeneration(namespace) !== gen) return undefined;
      let content = parsed.content as CallToolResult["content"];
      let markdown = typeof parsed.markdown === "string" ? parsed.markdown : undefined;
      let pageTexts = Array.isArray(parsed.pageTexts)
        ? parsed.pageTexts.filter((value): value is string => typeof value === "string")
        : undefined;
      let paginated = typeof parsed.paginated === "boolean" ? parsed.paginated : undefined;
      // Lazily clean legacy pre-cleaned edge cache entries lacking `markdown` / `pageTexts`.
      if (markdown === undefined && content[0]?.type === "text" && typeof content[0].text === "string") {
        const split = splitAndCleanPages(content[0].text);
        if (split.markdown) {
          markdown = split.markdown;
          pageTexts = split.hasPageBoundaries ? [...split.pageTexts] : undefined;
          paginated = split.hasPageBoundaries ? true : undefined;
          content = [{ type: "text", text: split.markdown }, ...content.slice(1)];
        }
      }
      const entry: CachedWorkerSheet = {
        content,
        ...(markdown !== undefined ? { markdown } : {}),
        ...(pageTexts && pageTexts.length > 0 ? { pageTexts } : {}),
        ...(paginated !== undefined ? { paginated } : {}),
        verifiedProjects: Array.isArray(parsed.verifiedProjects)
          ? parsed.verifiedProjects.filter((value): value is number => typeof value === "number")
          : [],
      };
      this.trackEdgeUrl(namespace, url);
      putBounded(this.#sheets, key, { namespace, expiresAt: now + WORKER_SHEET_ISOLATE_TTL_MS, value: entry });
      return entry;
    } catch {
      return undefined;
    }
  }

  setTaskSheet(
    namespace: string,
    unitId: number,
    taskDefinitionId: number,
    entry: CachedWorkerSheet,
    waitUntil?: WaitUntil,
    expectedNamespaceGen?: number,
  ): void {
    const gen = this.namespaceGeneration(namespace);
    if (expectedNamespaceGen !== undefined && gen !== expectedNamespaceGen) return;
    const now = this.#now();
    const deduped: CachedWorkerSheet = {
      content: entry.content,
      ...(entry.markdown !== undefined ? { markdown: entry.markdown } : {}),
      ...(entry.pageTexts?.length ? { pageTexts: entry.pageTexts } : {}),
      ...(entry.paginated !== undefined ? { paginated: entry.paginated } : {}),
      verifiedProjects: [...new Set(entry.verifiedProjects)],
    };
    putBounded(this.#sheets, `${namespace}:${unitId}:${taskDefinitionId}`, {
      namespace,
      expiresAt: now + WORKER_SHEET_ISOLATE_TTL_MS,
      value: deduped,
    });
    const edge = this.edge();
    if (!edge) return;
    const url = this.edgeSheetUrl(namespace, unitId, taskDefinitionId);
    this.trackEdgeUrl(namespace, url);
    const write = edge.put(
      url,
      new Response(JSON.stringify(deduped), {
        headers: {
          "content-type": "application/json",
          "cache-control": `public, max-age=${WORKER_SHEET_EDGE_TTL_S}`,
        },
      }),
    ).catch(() => undefined);
    if (waitUntil) waitUntil(write);
  }

  invalidateNamespace(namespace: string, waitUntil?: WaitUntil): void {
    this.#writeSeq += 1;
    this.#namespaceWriteGen.set(namespace, this.#writeSeq);
    this.#namespaceGenerations.set(namespace, this.namespaceGeneration(namespace) + 1);
    deleteNamespaceEntries(this.#projects, namespace);
    deleteNamespaceEntries(this.#units, namespace);
    deleteNamespaceEntries(this.#sheets, namespace);
    const edge = this.edge();
    const urls = this.#trackedEdgeUrls.get(namespace);
    if (urls) {
      this.#trackedEdgeUrls.delete(namespace);
      if (edge?.delete) {
        const purge = Promise.all([...urls].map((url) => edge.delete!(url).catch(() => false)));
        if (waitUntil) waitUntil(purge);
      }
    }
  }
}

export class CachedWorkerService extends OnTrackService {
  readonly cacheNamespace: string;
  private readonly initialBaseUrl: string;
  private readonly initialUsername: string;
  private readonly usedCachedProjectsScopes = new Set<boolean>();
  private invalidated = false;

  constructor(
    sessionState: SessionState,
    client: OnTrackClient,
    clock: Clock,
    readonly workerCache: WorkerReadCache,
    namespace: string,
    private readonly waitUntil?: WaitUntil,
    private readonly epochCoordinator?: WorkerEpochCoordinator,
  ) {
    super(sessionState, client, clock);
    if (!namespace.trim()) throw new Error("Worker cache namespace must not be empty");
    this.cacheNamespace = namespace;
    this.initialBaseUrl = sessionState.current.baseUrl;
    this.initialUsername = sessionState.current.username;
  }

  canUseCache(): boolean {
    if (this.invalidated) return false;
    const current = this.sessionState.current;
    return current.baseUrl === this.initialBaseUrl && current.username === this.initialUsername;
  }

  /** Re-checks principal identity and durable DO cache epoch before populating isolate/edge caches. */
  async canPopulateCache(): Promise<boolean> {
    if (!this.canUseCache()) return false;
    if (!this.epochCoordinator?.readEpoch) return true;
    try {
      const currentEpoch = await this.epochCoordinator.readEpoch();
      if (currentEpoch !== this.epochCoordinator.epoch) {
        this.invalidated = true;
        this.workerCache.invalidateNamespace(this.cacheNamespace, this.waitUntil);
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Invalidates local isolate/edge cache and advances the durable DO cache epoch across all isolates. */
  async invalidateDurable(scope: "projects" | "namespace"): Promise<void> {
    this.invalidated = true;
    if (scope === "namespace") {
      this.workerCache.invalidateNamespace(this.cacheNamespace, this.waitUntil);
    } else {
      this.workerCache.invalidateProjects(this.cacheNamespace);
    }
    if (this.epochCoordinator?.bumpEpoch) {
      await this.epochCoordinator.bumpEpoch();
    }
  }

  override async resolveKnownUnitId(projectId: number): Promise<number | undefined> {
    const known = this.client.knownUnitId(projectId);
    if (known !== undefined || !this.canUseCache()) return known;
    const cached = this.workerCache.knownUnitId(this.cacheNamespace, projectId);
    if (cached !== undefined) this.client.rememberProjectUnit(projectId, cached);
    return cached;
  }

  protected override async loadProjects(includeInactive: boolean): Promise<ProjectSummary[]> {
    const gen = this.workerCache.projectsGeneration(this.cacheNamespace);
    if (this.canUseCache()) {
      const cached = this.workerCache.getProjects(this.cacheNamespace, includeInactive);
      if (cached) {
        this.client.seedProjects(includeInactive, cached);
        return cached;
      }
    }
    const fresh = await super.loadProjects(includeInactive);
    if (await this.canPopulateCache()) this.workerCache.setProjects(this.cacheNamespace, includeInactive, fresh, gen);
    return fresh;
  }

  protected override async loadProjectsLive(includeInactive: boolean): Promise<ProjectSummary[]> {
    const gen = this.workerCache.projectsGeneration(this.cacheNamespace);
    const fresh = await super.loadProjectsLive(includeInactive);
    this.usedCachedProjectsScopes.delete(includeInactive);
    if (await this.canPopulateCache()) this.workerCache.setProjects(this.cacheNamespace, includeInactive, fresh, gen);
    return fresh;
  }

  protected override async loadProjectsForResolve(includeInactive: boolean): Promise<ProjectSummary[]> {
    if (this.canUseCache()) {
      const cached = this.workerCache.getProjects(this.cacheNamespace, includeInactive);
      if (cached) {
        this.usedCachedProjectsScopes.add(includeInactive);
        this.client.seedProjects(includeInactive, cached);
        return cached;
      }
    }
    return this.loadProjects(includeInactive);
  }

  protected override async refreshProjectsForResolve(includeInactive: boolean): Promise<ProjectSummary[] | undefined> {
    if (!this.usedCachedProjectsScopes.has(includeInactive)) return undefined;
    this.usedCachedProjectsScopes.delete(includeInactive);
    return this.loadProjectsLive(includeInactive);
  }

  protected override async loadProject(projectId: number, options?: { readonly live?: boolean }): Promise<Project> {
    // Always fetch volatile project details (task statuses and unread comment counts) live from OnTrack
    // so concurrent isolates, late-committing timeouts, and web UI changes never observe stale state.
    return super.loadProject(projectId, options);
  }

  protected override async loadUnit(unitId: number, options?: { readonly live?: boolean }): Promise<Unit> {
    const nsGen = this.workerCache.namespaceGeneration(this.cacheNamespace);
    if (!options?.live && this.canUseCache()) {
      const cached = await this.workerCache.getUnit(this.cacheNamespace, unitId);
      if (cached && this.canUseCache()) {
        this.client.seedUnit(cached);
        return cached;
      }
    }
    const fresh = await super.loadUnit(unitId, options);
    if (await this.canPopulateCache()) this.workerCache.setUnit(this.cacheNamespace, fresh, this.waitUntil, nsGen);
    return fresh;
  }

  protected override async loadTaskComments(projectId: number, taskDefinitionId: number): Promise<TaskComment[]> {
    // Never cache comment reads: fetching comments marks them read upstream and
    // newly arrived tutor replies must appear immediately across all isolates.
    return super.loadTaskComments(projectId, taskDefinitionId);
  }
}
