import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { decodeProject, decodeProjectSummaries, decodeUnit, encodeProject, encodeProjectSummaries, encodeUnit } from "./cache-codec.js";
import type { Environment } from "./config.js";
import { assemblePagedMarkdown, cleanExtractedMarkdown, splitAndCleanPages } from "./markdown-slice.js";
import type { Project, ProjectSummary, Unit } from "./types.js";

// Lightweight zero-DB flat-file cache for converted task-sheet Markdown,
// unit definitions, and short-TTL project snapshots. Strictly keyed by
// (baseUrl, username, ...), never used for credentials or comment reads,
// non-fatal on I/O failures, refreshed by --fresh, and disabled by ONTRACK_NO_CACHE=1.

export const SHEET_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
export const UNIT_TTL_MS = 6 * 60 * 60 * 1_000;
export const PROJECTS_TTL_MS = 5 * 60 * 1_000;
export const PROJECT_DETAIL_TTL_MS = 45 * 1_000;

const CACHE_BUCKETS = ["units", "sheets", "projects", "projects-detail", "comments", "epochs"] as const;

const SHEET_HEADER_PREFIX = "<!-- ontrack-sheet-cache:1 ";
const SHEET_HEADER_SUFFIX = " -->";

export interface CachedSheet {
  readonly fresh: boolean;
  readonly pages: number;
  readonly markdown: string;
  readonly pageRanges?: readonly (readonly [number, number])[];
  /** True when reliable page boundaries exist; false when converter emitted none; undefined on legacy pre-pagination caches. */
  readonly paginated?: boolean;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly verifiedProjects: readonly number[];
}

export interface SheetCacheWrite {
  readonly pages: number;
  readonly markdown: string;
  readonly pageRanges?: readonly (readonly [number, number])[] | undefined;
  readonly etag?: string | null | undefined;
  readonly lastModified?: string | null | undefined;
  readonly verifiedProjects?: readonly number[];
}

export interface ReadCacheOptions {
  readonly cacheDir?: string;
  readonly now?: () => number;
}

export function defaultCacheDir(
  env: Environment = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir = homedir(),
): string {
  if (platform === "win32") {
    const root = env.LOCALAPPDATA?.trim() || join(homeDir, "AppData", "Local");
    return join(root, "ontrack-cli", "cache");
  }
  const root = env.XDG_CACHE_HOME?.trim() || join(homeDir, ".cache");
  return join(root, "ontrack-cli");
}

function hashKey(...parts: readonly (string | number | boolean)[]): string {
  return createHash("sha256").update(parts.map(String).join("\0")).digest("hex");
}

async function atomicWrite(path: string, content: string): Promise<void> {
  const dir = dirname(path);
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(tmp, path);
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

function normalizeLegacyCachedSheet(raw: string, expectedPages?: number): {
  readonly markdown: string;
  readonly pageRanges: readonly (readonly [number, number])[];
  readonly hasPageBoundaries: boolean;
} | undefined {
  const titleMatch = /^(#\s+[^\n]+)\n\n([\s\S]*)$/u.exec(raw);
  if (titleMatch) {
    const heading = cleanExtractedMarkdown(titleMatch[1]!).replace(/\s+/gu, " ");
    const split = splitAndCleanPages(titleMatch[2]!, { expectedPages });
    if (!split.markdown) return undefined;
    return { ...assemblePagedMarkdown(`${heading}\n\n`, split.pageTexts), hasPageBoundaries: split.hasPageBoundaries };
  }
  const split = splitAndCleanPages(raw, { expectedPages });
  if (!split.markdown) return undefined;
  return { ...assemblePagedMarkdown("", split.pageTexts), hasPageBoundaries: split.hasPageBoundaries };
}

export async function clearReadCache(cacheDir: string): Promise<void> {
  await Promise.all(
    CACHE_BUCKETS.map((bucket) => rm(join(cacheDir, bucket), { recursive: true, force: true }).catch(() => undefined)),
  );
}

export class ReadCache {
  readonly dir: string;
  readonly #now: () => number;

  constructor(options: ReadCacheOptions = {}) {
    this.dir = options.cacheDir ?? defaultCacheDir();
    this.#now = options.now ?? Date.now;
  }

  private sheetPath(baseUrl: string, username: string, unitId: number, taskDefinitionId: number): string {
    return join(this.dir, "sheets", `${hashKey(baseUrl, username, unitId, taskDefinitionId)}.md`);
  }

  private unitPath(baseUrl: string, username: string, unitId: number): string {
    return join(this.dir, "units", `${hashKey(baseUrl, username, unitId)}.json`);
  }

  private projectsPath(baseUrl: string, username: string, includeInactive: boolean): string {
    return join(this.dir, "projects", `${hashKey(baseUrl, username, includeInactive)}.json`);
  }

  private projectDetailPath(baseUrl: string, username: string, projectId: number): string {
    return join(this.dir, "projects-detail", `${hashKey(baseUrl, username, projectId)}.json`);
  }

  private accountEpochPath(baseUrl: string, username: string): string {
    return join(this.dir, "epochs", `${hashKey("account", baseUrl, username)}.epoch`);
  }

  private projectEpochPath(baseUrl: string, username: string, projectId: number): string {
    return join(this.dir, "epochs", `${hashKey("project", baseUrl, username, projectId)}.epoch`);
  }

  private async readEpochFile(path: string): Promise<string | undefined> {
    try {
      const value = (await readFile(path, "utf8")).trim();
      return value.length > 0 ? value : undefined;
    } catch {
      return undefined;
    }
  }

  private async readOrInitEpochFile(path: string): Promise<string | undefined> {
    const existing = await this.readEpochFile(path);
    if (existing !== undefined) return existing;
    const token = this.nextEpochToken();
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, token, { encoding: "utf8", mode: 0o600, flag: "wx" });
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
        return this.readEpochFile(path);
      }
      return undefined;
    }
  }

  /**
   * Reads the current cross-process epoch token for an account (and optional project).
   * Returns `undefined` when any required epoch file is missing (e.g. fresh cache dir or after logout/clearAll)
   * so missing epoch files can never match a prior epoch.
   */
  async readEpoch(baseUrl: string, username: string, projectId?: number): Promise<string | undefined> {
    if (projectId === undefined) {
      return this.readEpochFile(this.accountEpochPath(baseUrl, username));
    }
    const [accountEpoch, projectEpoch] = await Promise.all([
      this.readEpochFile(this.accountEpochPath(baseUrl, username)),
      this.readEpochFile(this.projectEpochPath(baseUrl, username, projectId)),
    ]);
    if (accountEpoch === undefined || projectEpoch === undefined) return undefined;
    return `${accountEpoch}|${projectEpoch}`;
  }

  /**
   * Reads or atomically initializes (via `O_EXCL` / `wx`) unique UUID epoch token(s) before an upstream fetch.
   * Passed as `expectedEpoch` to `set*` calls so delayed reads can never overwrite a newer invalidation or logout.
   */
  async readOrInitEpoch(baseUrl: string, username: string, projectId?: number): Promise<string | undefined> {
    if (projectId === undefined) {
      return this.readOrInitEpochFile(this.accountEpochPath(baseUrl, username));
    }
    const [accountEpoch, projectEpoch] = await Promise.all([
      this.readOrInitEpochFile(this.accountEpochPath(baseUrl, username)),
      this.readOrInitEpochFile(this.projectEpochPath(baseUrl, username, projectId)),
    ]);
    if (accountEpoch === undefined || projectEpoch === undefined) return undefined;
    return `${accountEpoch}|${projectEpoch}`;
  }

  private nextEpochToken(): string {
    return `${this.#now()}:${process.pid}:${randomUUID()}`;
  }

  private async bumpAccountEpoch(baseUrl: string, username: string): Promise<void> {
    await atomicWrite(this.accountEpochPath(baseUrl, username), this.nextEpochToken());
  }

  private async bumpProjectEpoch(baseUrl: string, username: string, projectId: number): Promise<void> {
    await atomicWrite(this.projectEpochPath(baseUrl, username, projectId), this.nextEpochToken());
  }

  async getSheet(baseUrl: string, username: string, unitId: number, taskDefinitionId: number): Promise<CachedSheet | undefined> {
    try {
      const content = await readFile(this.sheetPath(baseUrl, username, unitId, taskDefinitionId), "utf8");
      const newline = content.indexOf("\n");
      if (newline === -1) return undefined;
      const firstLine = content.slice(0, newline);
      if (!firstLine.startsWith(SHEET_HEADER_PREFIX) || !firstLine.endsWith(SHEET_HEADER_SUFFIX)) return undefined;
      const meta = JSON.parse(firstLine.slice(SHEET_HEADER_PREFIX.length, -SHEET_HEADER_SUFFIX.length)) as {
        readonly fetchedAt?: unknown;
        readonly epoch?: unknown;
        readonly pages?: unknown;
        readonly cleaned?: unknown;
        readonly pageRanges?: unknown;
        readonly etag?: unknown;
        readonly lastModified?: unknown;
        readonly verifiedProjects?: unknown;
      };
      if (
        typeof meta.fetchedAt !== "number"
        || typeof meta.pages !== "number"
        || meta.pages <= 0
        || typeof meta.epoch !== "string"
        || !meta.epoch
      ) {
        return undefined;
      }
      const rawMarkdown = content.slice(newline + 1);
      if (!rawMarkdown) return undefined;
      const age = this.#now() - meta.fetchedAt;
      const fresh = age >= 0 && age <= SHEET_TTL_MS;
      const etag = typeof meta.etag === "string" && meta.etag ? meta.etag : undefined;
      const lastModified = typeof meta.lastModified === "string" && meta.lastModified ? meta.lastModified : undefined;
      if (!fresh && !etag && !lastModified) return undefined;
      if ((await this.readEpoch(baseUrl, username)) !== meta.epoch) return undefined;
      const verifiedProjects = Array.isArray(meta.verifiedProjects)
        ? meta.verifiedProjects.filter((value): value is number => typeof value === "number")
        : [];
      let markdown = rawMarkdown;
      let pageRanges: readonly (readonly [number, number])[] | undefined;
      let paginated: boolean | undefined;
      if (meta.cleaned === true) {
        pageRanges = Array.isArray(meta.pageRanges)
          ? meta.pageRanges.filter(
              (range): range is readonly [number, number] =>
                Array.isArray(range)
                && range.length === 2
                && typeof range[0] === "number"
                && typeof range[1] === "number"
                && range[0] >= 0
                && range[1] >= range[0]
                && range[1] <= markdown.length,
            )
          : undefined;
        paginated = meta.pages <= 1 || (pageRanges !== undefined && pageRanges.length > 1) ? true : undefined;
      } else {
        // Lazily upgrade legacy pre-cleaned sheet cache files in place without forcing a network re-download.
        const upgraded = normalizeLegacyCachedSheet(rawMarkdown, meta.pages);
        if (!upgraded) return undefined;
        markdown = upgraded.markdown;
        pageRanges = upgraded.pageRanges;
        // Multi-page legacy cache files without explicit page-break markers lack reliable pagination metadata;
        // leave `paginated: undefined` so `--pages` triggers a fresh reconversion instead of failing or serving unsplit text.
        paginated = meta.pages <= 1 || upgraded.hasPageBoundaries ? true : undefined;
      }
      return {
        fresh,
        pages: meta.pages,
        markdown,
        ...(pageRanges && pageRanges.length > 0 ? { pageRanges } : {}),
        ...(paginated !== undefined ? { paginated } : {}),
        ...(etag ? { etag } : {}),
        ...(lastModified ? { lastModified } : {}),
        verifiedProjects,
      };
    } catch {
      return undefined;
    }
  }

  async setSheet(
    baseUrl: string,
    username: string,
    unitId: number,
    taskDefinitionId: number,
    entry: SheetCacheWrite,
    options?: { readonly expectedEpoch?: string | undefined },
  ): Promise<void> {
    const epoch = options !== undefined ? options.expectedEpoch : await this.readOrInitEpoch(baseUrl, username);
    if (!epoch) return;
    if (options !== undefined && (await this.readEpoch(baseUrl, username)) !== epoch) {
      return;
    }
    const meta = {
      fetchedAt: this.#now(),
      epoch,
      pages: entry.pages,
      cleaned: true,
      ...(entry.pageRanges?.length ? { pageRanges: entry.pageRanges } : {}),
      ...(entry.etag ? { etag: entry.etag } : {}),
      ...(entry.lastModified ? { lastModified: entry.lastModified } : {}),
      ...(entry.verifiedProjects?.length ? { verifiedProjects: [...new Set(entry.verifiedProjects)] } : {}),
    };
    const path = this.sheetPath(baseUrl, username, unitId, taskDefinitionId);
    const body = `${SHEET_HEADER_PREFIX}${JSON.stringify(meta)}${SHEET_HEADER_SUFFIX}\n${entry.markdown}`;
    await atomicWrite(path, body);
    if ((await this.readEpoch(baseUrl, username)) !== epoch) {
      await rm(path, { force: true }).catch(() => undefined);
    }
  }

  async getUnit(baseUrl: string, username: string, unitId: number): Promise<Unit | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.unitPath(baseUrl, username, unitId), "utf8")) as {
        readonly v?: unknown;
        readonly fetchedAt?: unknown;
        readonly epoch?: unknown;
        readonly data?: unknown;
      };
      if (parsed.v !== 1 || typeof parsed.fetchedAt !== "number" || typeof parsed.epoch !== "string" || !parsed.epoch) {
        return undefined;
      }
      const age = this.#now() - parsed.fetchedAt;
      if (age < 0 || age > UNIT_TTL_MS) return undefined;
      if ((await this.readEpoch(baseUrl, username)) !== parsed.epoch) return undefined;
      return decodeUnit(parsed.data);
    } catch {
      return undefined;
    }
  }

  async setUnit(
    baseUrl: string,
    username: string,
    unit: Unit,
    options?: { readonly expectedEpoch?: string | undefined },
  ): Promise<void> {
    const epoch = options !== undefined ? options.expectedEpoch : await this.readOrInitEpoch(baseUrl, username);
    if (!epoch) return;
    if (options !== undefined && (await this.readEpoch(baseUrl, username)) !== epoch) {
      return;
    }
    const path = this.unitPath(baseUrl, username, unit.id);
    const payload = JSON.stringify({ v: 1, fetchedAt: this.#now(), epoch, data: encodeUnit(unit) });
    await atomicWrite(path, payload);
    if ((await this.readEpoch(baseUrl, username)) !== epoch) {
      await rm(path, { force: true }).catch(() => undefined);
    }
  }

  async getProjects(baseUrl: string, username: string, includeInactive: boolean): Promise<ProjectSummary[] | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.projectsPath(baseUrl, username, includeInactive), "utf8")) as {
        readonly v?: unknown;
        readonly fetchedAt?: unknown;
        readonly epoch?: unknown;
        readonly data?: unknown;
      };
      if (parsed.v !== 1 || typeof parsed.fetchedAt !== "number" || typeof parsed.epoch !== "string" || !parsed.epoch) {
        return undefined;
      }
      const age = this.#now() - parsed.fetchedAt;
      if (age < 0 || age > PROJECTS_TTL_MS) return undefined;
      if ((await this.readEpoch(baseUrl, username)) !== parsed.epoch) return undefined;
      return decodeProjectSummaries(parsed.data);
    } catch {
      return undefined;
    }
  }

  async setProjects(
    baseUrl: string,
    username: string,
    includeInactive: boolean,
    projects: readonly ProjectSummary[],
    options?: { readonly expectedEpoch?: string | undefined },
  ): Promise<void> {
    const epoch = options !== undefined ? options.expectedEpoch : await this.readOrInitEpoch(baseUrl, username);
    if (!epoch) return;
    if (options !== undefined && (await this.readEpoch(baseUrl, username)) !== epoch) {
      return;
    }
    const path = this.projectsPath(baseUrl, username, includeInactive);
    const payload = JSON.stringify({ v: 1, fetchedAt: this.#now(), epoch, data: encodeProjectSummaries(projects) });
    await atomicWrite(path, payload);
    if ((await this.readEpoch(baseUrl, username)) !== epoch) {
      await rm(path, { force: true }).catch(() => undefined);
    }
  }

  async clearProjects(baseUrl: string, username: string): Promise<void> {
    await this.bumpAccountEpoch(baseUrl, username);
    await Promise.all([
      rm(this.projectsPath(baseUrl, username, false), { force: true }).catch(() => undefined),
      rm(this.projectsPath(baseUrl, username, true), { force: true }).catch(() => undefined),
    ]);
  }

  async getProject(baseUrl: string, username: string, projectId: number): Promise<Project | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.projectDetailPath(baseUrl, username, projectId), "utf8")) as {
        readonly v?: unknown;
        readonly fetchedAt?: unknown;
        readonly epoch?: unknown;
        readonly data?: unknown;
      };
      if (parsed.v !== 1 || typeof parsed.fetchedAt !== "number" || typeof parsed.epoch !== "string" || !parsed.epoch) {
        return undefined;
      }
      const age = this.#now() - parsed.fetchedAt;
      if (age < 0 || age > PROJECT_DETAIL_TTL_MS) return undefined;
      if ((await this.readEpoch(baseUrl, username, projectId)) !== parsed.epoch) return undefined;
      return decodeProject(parsed.data);
    } catch {
      return undefined;
    }
  }

  async setProject(
    baseUrl: string,
    username: string,
    projectId: number,
    project: Project,
    options?: { readonly expectedEpoch?: string | undefined },
  ): Promise<void> {
    const epoch = options !== undefined ? options.expectedEpoch : await this.readOrInitEpoch(baseUrl, username, projectId);
    if (!epoch) return;
    if (options !== undefined && (await this.readEpoch(baseUrl, username, projectId)) !== epoch) {
      return;
    }
    const path = this.projectDetailPath(baseUrl, username, projectId);
    const payload = JSON.stringify({ v: 1, fetchedAt: this.#now(), epoch, data: encodeProject(project) });
    await atomicWrite(path, payload);
    if ((await this.readEpoch(baseUrl, username, projectId)) !== epoch) {
      await rm(path, { force: true }).catch(() => undefined);
    }
  }

  async invalidateProject(baseUrl: string, username: string, projectId: number): Promise<void> {
    await this.bumpProjectEpoch(baseUrl, username, projectId);
    await rm(this.projectDetailPath(baseUrl, username, projectId), { force: true }).catch(() => undefined);
  }

  async clearAll(): Promise<void> {
    await clearReadCache(this.dir);
  }
}
