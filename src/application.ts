import { isPdf, OnTrackService, placeholderFile, selectedDownloadTask, selectedTask, taskSheetTask, type SessionState } from "./application-core.js";
import type { CliApplication } from "./cli-app.js";
import type { OnTrackClient } from "./ontrack.js";
import { assertOutputAvailable, writeDownloadedFile, writeResourceArchive } from "./resources.js";
import { CliError } from "./errors.js";
import { sliceTaskSheetMarkdown, type TaskReadSliceOptions } from "./markdown-slice.js";
import type { ReadCache, SheetCacheWrite } from "./read-cache.js";
import { projectSummaryToJson } from "./serialize.js";
import type { Clock } from "./time.js";
import { submissionType, type TaskSubmissionOptions, type TaskSubmissionPlan } from "./submission.js";
import type { Project, ProjectSummary, TaskComment, TaskDefinition, Unit } from "./types.js";
import { prepareUploads } from "./uploads.js";

export type { SessionState } from "./application-core.js";

export interface OnTrackApplicationOptions {
  readonly cache?: ReadCache | undefined;
  /** Bypass cache reads while still writing fresh upstream results back to cache. */
  readonly fresh?: boolean | undefined;
}

const cacheInvalidationGen = new WeakMap<object, number>();

function readCacheGen(cache: object | undefined): number {
  return cache ? (cacheInvalidationGen.get(cache) ?? 0) : 0;
}

function bumpCacheGen(cache: object | undefined): void {
  if (!cache) return;
  cacheInvalidationGen.set(cache, (cacheInvalidationGen.get(cache) ?? 0) + 1);
}

function findUnitTaskDefinition(unit: Unit, reference: string): TaskDefinition | undefined {
  const normalized = reference.trim().toLowerCase();
  const byAbbr = unit.task_definitions.find((candidate) => candidate.abbreviation.toLowerCase() === normalized);
  if (byAbbr) return byAbbr;
  if (/^\d+$/u.test(normalized)) {
    const numericId = Number(normalized);
    return unit.task_definitions.find((candidate) => candidate.id === numericId);
  }
  return undefined;
}

// The CLI's application: the shared service plus what needs a file system.
export class OnTrackApplication extends OnTrackService implements CliApplication {
  private readonly cache: ReadCache | undefined;
  private readonly fresh: boolean;
  private readonly initialBaseUrl: string;
  private readonly initialUsername: string;

  constructor(
    sessionState: SessionState,
    client: OnTrackClient,
    clock: Clock,
    private readonly signal?: AbortSignal,
    options?: OnTrackApplicationOptions,
  ) {
    super(sessionState, client, clock);
    this.cache = options?.cache;
    this.fresh = options?.fresh === true;
    this.initialBaseUrl = sessionState.current.baseUrl;
    this.initialUsername = sessionState.current.username;
  }

  private get readCache(): ReadCache | undefined {
    return this.fresh ? undefined : this.cache;
  }

  private readonly usedCachedProjectsScopes = new Set<boolean>();

  private canUseCacheFor(baseUrl: string, username: string): boolean {
    const current = this.sessionState.current;
    return current.baseUrl === this.initialBaseUrl
      && current.username === this.initialUsername
      && current.baseUrl === baseUrl
      && current.username === username;
  }

  private async prepareDiskEpoch(baseUrl: string, username: string, projectId?: number): Promise<{
    readonly enabled: boolean;
    readonly epoch: string | undefined;
  }> {
    if (!this.cache || typeof this.cache.readOrInitEpoch !== "function") {
      return { enabled: false, epoch: undefined };
    }
    return {
      enabled: true,
      epoch: await this.cache.readOrInitEpoch(baseUrl, username, projectId),
    };
  }

  protected override async loadProjects(includeInactive: boolean): Promise<ProjectSummary[]> {
    const { baseUrl, username } = this.sessionState.current;
    const startGen = readCacheGen(this.cache);
    const diskEpoch = await this.prepareDiskEpoch(baseUrl, username);
    const fresh = await super.loadProjects(includeInactive);
    if (this.cache && this.canUseCacheFor(baseUrl, username) && readCacheGen(this.cache) === startGen) {
      if (!diskEpoch.enabled || diskEpoch.epoch !== undefined) {
        await this.cache.setProjects(
          baseUrl,
          username,
          includeInactive,
          fresh,
          diskEpoch.enabled ? { expectedEpoch: diskEpoch.epoch } : undefined,
        );
      }
    }
    return fresh;
  }

  protected override async loadProjectsLive(includeInactive: boolean): Promise<ProjectSummary[]> {
    const { baseUrl, username } = this.sessionState.current;
    const startGen = readCacheGen(this.cache);
    const diskEpoch = await this.prepareDiskEpoch(baseUrl, username);
    const fresh = await super.loadProjectsLive(includeInactive);
    this.usedCachedProjectsScopes.delete(includeInactive);
    if (this.cache && this.canUseCacheFor(baseUrl, username) && readCacheGen(this.cache) === startGen) {
      if (!diskEpoch.enabled || diskEpoch.epoch !== undefined) {
        await this.cache.setProjects(
          baseUrl,
          username,
          includeInactive,
          fresh,
          diskEpoch.enabled ? { expectedEpoch: diskEpoch.epoch } : undefined,
        );
      }
    }
    return fresh;
  }

  protected override async loadProjectsForResolve(includeInactive: boolean): Promise<ProjectSummary[]> {
    const reader = this.readCache;
    const { baseUrl, username } = this.sessionState.current;
    if (!reader || !this.canUseCacheFor(baseUrl, username)) return this.loadProjects(includeInactive);
    const cached = await reader.getProjects(baseUrl, username, includeInactive);
    if (cached && this.canUseCacheFor(baseUrl, username)) {
      this.usedCachedProjectsScopes.add(includeInactive);
      this.client.seedProjects(includeInactive, cached);
      return cached;
    }
    return this.loadProjects(includeInactive);
  }

  protected override async refreshProjectsForResolve(includeInactive: boolean): Promise<ProjectSummary[] | undefined> {
    if (!this.cache || !this.usedCachedProjectsScopes.has(includeInactive)) return undefined;
    this.usedCachedProjectsScopes.delete(includeInactive);
    return this.loadProjectsLive(includeInactive);
  }

  protected override async loadProject(projectId: number, options?: { readonly live?: boolean }): Promise<Project> {
    const { baseUrl, username } = this.sessionState.current;
    const reader = options?.live ? undefined : this.readCache;
    if (reader && this.canUseCacheFor(baseUrl, username)) {
      const cached = await reader.getProject(baseUrl, username, projectId);
      if (cached && this.canUseCacheFor(baseUrl, username)) {
        this.client.seedProject(cached);
        return cached;
      }
    }
    const startGen = readCacheGen(this.cache);
    const diskEpoch = await this.prepareDiskEpoch(baseUrl, username, projectId);
    const fresh = await super.loadProject(projectId, options);
    if (this.cache && this.canUseCacheFor(baseUrl, username) && readCacheGen(this.cache) === startGen) {
      if (!diskEpoch.enabled || diskEpoch.epoch !== undefined) {
        await this.cache.setProject(
          baseUrl,
          username,
          projectId,
          fresh,
          diskEpoch.enabled ? { expectedEpoch: diskEpoch.epoch } : undefined,
        );
      }
    }
    return fresh;
  }

  protected override async loadUnit(unitId: number, options?: { readonly live?: boolean }): Promise<Unit> {
    const { baseUrl, username } = this.sessionState.current;
    const reader = options?.live ? undefined : this.readCache;
    if (reader && this.canUseCacheFor(baseUrl, username)) {
      const cached = await reader.getUnit(baseUrl, username, unitId);
      if (cached && this.canUseCacheFor(baseUrl, username)) {
        this.client.seedUnit(cached);
        return cached;
      }
    }
    const startGen = readCacheGen(this.cache);
    const diskEpoch = await this.prepareDiskEpoch(baseUrl, username);
    const fresh = await super.loadUnit(unitId, options);
    if (this.cache && this.canUseCacheFor(baseUrl, username) && readCacheGen(this.cache) === startGen) {
      if (!diskEpoch.enabled || diskEpoch.epoch !== undefined) {
        await this.cache.setUnit(
          baseUrl,
          username,
          fresh,
          diskEpoch.enabled ? { expectedEpoch: diskEpoch.epoch } : undefined,
        );
      }
    }
    return fresh;
  }

  protected override async loadTaskComments(projectId: number, taskDefinitionId: number): Promise<TaskComment[]> {
    // Never cache comment reads: OnTrack marks non-discussion comments read as a side effect of GET.
    try {
      return await super.loadTaskComments(projectId, taskDefinitionId);
    } finally {
      await this.onProjectMutated(projectId, taskDefinitionId);
    }
  }

  protected override async onProjectMutated(projectId: number, _taskDefinitionId?: number): Promise<void> {
    const cache = this.cache;
    if (!cache) return;
    bumpCacheGen(cache);
    const { baseUrl, username } = this.sessionState.current;
    await cache.invalidateProject(baseUrl, username, projectId);
    if (baseUrl !== this.initialBaseUrl || username !== this.initialUsername) {
      await cache.invalidateProject(this.initialBaseUrl, this.initialUsername, projectId);
    }
  }

  override async projects(options: { readonly includeInactive: boolean; readonly live?: boolean }): Promise<unknown> {
    if (options.live) {
      return (await this.loadProjectsLive(options.includeInactive)).map(projectSummaryToJson);
    }
    return super.projects(options);
  }

  override async tasks(projectId: number, options: { readonly statuses: readonly string[]; readonly live?: boolean }): Promise<unknown> {
    if (options.live) {
      let tasks = (await this.snapshot(projectId, { live: true })).tasks;
      if (options.statuses.length > 0) {
        const allowed = new Set(options.statuses);
        tasks = tasks.filter((task) => allowed.has(task.status));
      }
      return tasks.map((task) => ({ ...task }));
    }
    return super.tasks(projectId, options);
  }

  protected override async resolveKnownUnitId(projectId: number): Promise<number | undefined> {
    const known = this.client.knownUnitId(projectId);
    const reader = this.readCache;
    const { baseUrl, username } = this.sessionState.current;
    if (known !== undefined || !reader || !this.canUseCacheFor(baseUrl, username)) return known;
    for (const includeInactive of [false, true]) {
      const cached = await reader.getProjects(baseUrl, username, includeInactive);
      if (!cached) continue;
      for (const project of cached) {
        this.client.rememberProjectUnit(project.id, project.unit.id);
      }
      const match = this.client.knownUnitId(projectId);
      if (match !== undefined) return match;
    }
    return undefined;
  }

  async resourcesDownload(projectId: number, options: { readonly output?: string; readonly force?: boolean }): Promise<unknown> {
    const destination = options.output ?? `ontrack-resources-${projectId}.zip`;
    if (!options.force) await assertOutputAvailable(destination);
    const archive = await this.client.downloadProjectResources(projectId);
    const archivePath = await writeResourceArchive(
      destination,
      archive.bytes,
      this.signal,
      undefined,
      options.force,
    );
    return {
      project_id: archive.projectId,
      unit_id: archive.unitId,
      archive_path: archivePath,
      bytes_written: archive.bytes.length,
    };
  }

  async taskSheetDownload(projectId: number, task: string, options: { readonly output?: string; readonly force?: boolean }): Promise<unknown> {
    const { snapshot, selected, download, destination } = await this.validatedTaskSheet(projectId, task, options);
    const filePath = await writeDownloadedFile(destination, download.bytes, this.signal, undefined, options.force);
    return {
      project_id: projectId,
      unit_id: snapshot.unit.id,
      task_definition_id: selected.definition.id,
      task: selected.abbreviation,
      file_path: filePath,
      bytes_written: download.bytes.length,
      content_type: download.contentType,
    };
  }

  async taskResourcesDownload(projectId: number, task: string, options: { readonly output?: string; readonly force?: boolean }): Promise<unknown> {
    if (options.output && !options.force) await assertOutputAvailable(options.output);
    const snapshot = await this.snapshot(projectId);
    const selected = selectedDownloadTask(snapshot, task);
    if (selected.definition.has_task_resources === false) {
      throw new CliError("upstream_api", `Task ${selected.abbreviation} has no resources.`);
    }
    const download = await this.client.downloadTaskResources(snapshot.unit.id, selected.definition.id);
    if (placeholderFile(download.filename)) throw new CliError("upstream_api", `Task ${selected.abbreviation} has no resources.`);
    if (!download.filename && !options.output) {
      throw new CliError("upstream_contract", "OnTrack returned task resources without a filename");
    }
    const destination = options.output ?? download.filename as string;
    if (!options.output && !options.force) await assertOutputAvailable(destination);
    const filePath = await writeDownloadedFile(destination, download.bytes, this.signal, undefined, options.force);
    return {
      project_id: projectId,
      unit_id: snapshot.unit.id,
      task_definition_id: selected.definition.id,
      task: selected.abbreviation,
      file_path: filePath,
      bytes_written: download.bytes.length,
      content_type: download.contentType,
    };
  }

  async taskRead(projectId: number, task: string, options?: TaskReadSliceOptions): Promise<unknown> {
    if (options?.outline && (options.section || options.pages)) {
      throw new CliError("usage", "--outline cannot be combined with --section or --pages.");
    }
    const cache = this.cache;
    const reader = this.readCache;
    const { baseUrl, username } = this.sessionState.current;
    const formatOutput = (
      unitId: number,
      taskDefinitionId: number,
      abbreviation: string,
      unitCode: string,
      pages: number,
      markdown: string,
      pageTexts?: readonly string[],
    ) => ({
      project_id: projectId,
      unit_id: unitId,
      task_definition_id: taskDefinitionId,
      task: abbreviation,
      pages,
      markdown: sliceTaskSheetMarkdown(markdown, options, {
        title: `${unitCode} ${abbreviation} Task Sheet`,
        pages,
        pageTexts,
        hasWrapperTitle: true,
        paginated: pages <= 1 || (pageTexts !== undefined && pageTexts.length > 1),
      }),
    });
    const pageTextsFromRanges = (
      markdown: string,
      pageRanges?: readonly (readonly [number, number])[],
    ): readonly string[] | undefined => pageRanges?.map(([start, end]) => markdown.slice(start, end));
    const wantsPages = Boolean(options?.pages?.trim());

    if (reader && this.canUseCacheFor(baseUrl, username)) {
      // Zero-RTT fast path: if unit metadata + converted sheet Markdown are both cached
      // and this project was previously verified for that task definition, skip all network + PDF work.
      // Legacy cached sheets lacking pagination metadata (`paginated === undefined`) bypass cache when `--pages` is requested.
      const knownUnitId = await this.resolveKnownUnitId(projectId);
      if (knownUnitId !== undefined) {
        const cachedUnit = await reader.getUnit(baseUrl, username, knownUnitId);
        const definition = cachedUnit ? findUnitTaskDefinition(cachedUnit, task) : undefined;
        if (cachedUnit && definition && definition.has_task_sheet !== false) {
          const cachedSheet = await reader.getSheet(baseUrl, username, cachedUnit.id, definition.id);
          const needsPageReconvert = wantsPages && cachedSheet?.paginated === undefined;
          if (cachedSheet?.fresh && cachedSheet.verifiedProjects.includes(projectId) && !needsPageReconvert) {
            return formatOutput(
              cachedUnit.id,
              definition.id,
              definition.abbreviation,
              cachedUnit.code,
              cachedSheet.pages,
              cachedSheet.markdown,
              pageTextsFromRanges(cachedSheet.markdown, cachedSheet.pageRanges),
            );
          }
        }
      }
    }

    const startGen = readCacheGen(cache);
    const diskEpoch = await this.prepareDiskEpoch(baseUrl, username);
    const writeSheet = async (
      target: ReadCache,
      unitId: number,
      taskDefinitionId: number,
      entry: SheetCacheWrite,
    ): Promise<void> => {
      if (!this.canUseCacheFor(baseUrl, username) || readCacheGen(this.cache) !== startGen) return;
      if (diskEpoch.enabled && diskEpoch.epoch === undefined) return;
      await target.setSheet(
        baseUrl,
        username,
        unitId,
        taskDefinitionId,
        entry,
        diskEpoch.enabled ? { expectedEpoch: diskEpoch.epoch } : undefined,
      );
    };

    const snapshot = await this.snapshot(projectId);
    const selected = taskSheetTask(snapshot, task);

    if (reader && this.canUseCacheFor(baseUrl, username)) {
      const cachedSheet = await reader.getSheet(baseUrl, username, snapshot.unit.id, selected.definition.id);
      const needsPageReconvert = wantsPages && cachedSheet?.paginated === undefined;
      if (cachedSheet?.fresh && !needsPageReconvert) {
        if (!cachedSheet.verifiedProjects.includes(projectId)) {
          await writeSheet(reader, snapshot.unit.id, selected.definition.id, {
            pages: cachedSheet.pages,
            markdown: cachedSheet.markdown,
            pageRanges: cachedSheet.paginated ? cachedSheet.pageRanges : undefined,
            etag: cachedSheet.etag,
            lastModified: cachedSheet.lastModified,
            verifiedProjects: [...cachedSheet.verifiedProjects, projectId],
          });
        }
        return formatOutput(
          snapshot.unit.id,
          selected.definition.id,
          selected.abbreviation,
          snapshot.unit.code,
          cachedSheet.pages,
          cachedSheet.markdown,
          pageTextsFromRanges(cachedSheet.markdown, cachedSheet.pageRanges),
        );
      }
      if (cachedSheet && (cachedSheet.etag || cachedSheet.lastModified) && !needsPageReconvert) {
        const conditional = await this.client.downloadTaskSheetConditional(snapshot.unit.id, selected.definition.id, {
          ...(cachedSheet.etag ? { etag: cachedSheet.etag } : {}),
          ...(cachedSheet.lastModified ? { lastModified: cachedSheet.lastModified } : {}),
        });
        if (conditional.notModified) {
          await writeSheet(reader, snapshot.unit.id, selected.definition.id, {
            pages: cachedSheet.pages,
            markdown: cachedSheet.markdown,
            pageRanges: cachedSheet.paginated ? cachedSheet.pageRanges : undefined,
            etag: conditional.etag ?? cachedSheet.etag,
            lastModified: conditional.lastModified ?? cachedSheet.lastModified,
            verifiedProjects: [...cachedSheet.verifiedProjects, projectId],
          });
          return formatOutput(
            snapshot.unit.id,
            selected.definition.id,
            selected.abbreviation,
            snapshot.unit.code,
            cachedSheet.pages,
            cachedSheet.markdown,
            pageTextsFromRanges(cachedSheet.markdown, cachedSheet.pageRanges),
          );
        }
        if (placeholderFile(conditional.filename)) throw new CliError("upstream_api", `Task ${selected.abbreviation} has no task sheet.`);
        if (conditional.contentType !== "application/pdf" || !isPdf(conditional.bytes)) {
          throw new CliError("upstream_contract", "OnTrack returned an invalid task sheet PDF");
        }
        const { pdfToMarkdownDocument } = await import("./pdf.js");
        const document = await pdfToMarkdownDocument(conditional.bytes, `${snapshot.unit.code} ${selected.abbreviation} Task Sheet`);
        await writeSheet(reader, snapshot.unit.id, selected.definition.id, {
          pages: document.pages,
          markdown: document.markdown,
          pageRanges: document.pageRanges,
          etag: conditional.etag,
          lastModified: conditional.lastModified,
          verifiedProjects: [...cachedSheet.verifiedProjects, projectId],
        });
        return formatOutput(
          snapshot.unit.id,
          selected.definition.id,
          selected.abbreviation,
          snapshot.unit.code,
          document.pages,
          document.markdown,
          document.pageTexts,
        );
      }
    }

    const download = await this.downloadTaskSheet(snapshot, selected);
    const { pdfToMarkdownDocument } = await import("./pdf.js");
    const document = await pdfToMarkdownDocument(download.bytes, `${snapshot.unit.code} ${selected.abbreviation} Task Sheet`);
    if (cache) {
      await writeSheet(cache, snapshot.unit.id, selected.definition.id, {
        pages: document.pages,
        markdown: document.markdown,
        pageRanges: document.pageRanges,
        etag: download.etag,
        lastModified: download.lastModified,
        verifiedProjects: [projectId],
      });
    }
    return formatOutput(
      snapshot.unit.id,
      selected.definition.id,
      selected.abbreviation,
      snapshot.unit.code,
      document.pages,
      document.markdown,
      document.pageTexts,
    );
  }

  async prepareTaskSubmission(projectId: number, task: string, options: TaskSubmissionOptions): Promise<TaskSubmissionPlan> {
    const type = submissionType(options.type);
    const snapshot = await this.snapshot(projectId, { live: true });
    const selected = selectedTask(snapshot, task);
    const uploads = await prepareUploads(options.files, selected.definition.upload_requirements, this.signal);
    return {
      projectId,
      taskDefinitionId: selected.definition.id,
      task: selected.definition.abbreviation,
      previousStatus: selected.row.status,
      type,
      acceptTiiEula: options.acceptTiiEula ?? false,
      ...(options.comment === undefined ? {} : { comment: options.comment }),
      uploads,
    };
  }

  async submitTask(plan: TaskSubmissionPlan): Promise<unknown> {
    const updated = await this.client.submitTask(
      plan.projectId,
      plan.taskDefinitionId,
      plan.uploads,
      plan.comment === undefined
        ? { type: plan.type, acceptTiiEula: plan.acceptTiiEula }
        : { type: plan.type, comment: plan.comment, acceptTiiEula: plan.acceptTiiEula },
    );
    if (updated.task_definition_id !== plan.taskDefinitionId || updated.status !== plan.type) {
      throw new CliError("upstream_contract", `OnTrack did not accept task ${plan.task} as ${plan.type}`);
    }
    await this.onProjectMutated(plan.projectId, plan.taskDefinitionId);
    return {
      project_id: plan.projectId,
      task_definition_id: plan.taskDefinitionId,
      task: plan.task,
      previous_status: plan.previousStatus,
      status: updated.status,
      submission_type: plan.type,
      processing_async: true,
    };
  }

  private async validatedTaskSheet(
    projectId: number,
    task: string,
    options?: { readonly output?: string; readonly force?: boolean },
  ) {
    if (options?.output && !options.force) await assertOutputAvailable(options.output);
    const snapshot = await this.snapshot(projectId);
    const selected = taskSheetTask(snapshot, task);
    const destination = options?.output ?? `${snapshot.unit.code}-${selected.abbreviation}.pdf`;
    if (options && !options.output && !options.force) await assertOutputAvailable(destination);
    const download = await this.downloadTaskSheet(snapshot, selected);
    return { snapshot, selected, download, destination };
  }

}
