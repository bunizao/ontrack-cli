import { CliError } from "./errors.js";
import type { DownloadResponse } from "./http.js";
import type { OnTrackClient } from "./ontrack.js";
import { buildProjectSnapshot, type ProjectSnapshot, type TaskRow } from "./project-snapshot.js";
import { projectSummaryToJson, roleToJson, snapshotToJson, userToJson } from "./serialize.js";
import { writableTaskState, type WritableTaskState } from "./status.js";
import { submissionType, type TaskSubmissionOptions, type TaskSubmissionPlan } from "./submission.js";
import type { Clock } from "./time.js";
import type { PreparedUpload, Project, ProjectSummary, TaskComment, TaskDefinition, Unit, UploadRequirement, UserView } from "./types.js";

// What the CLI and the remote MCP Worker share: reads and small writes on OnTrack,
// with no file system. Runtime-neutral, checked by tsconfig.core.json.

/** The signed-in identity, as much of the session as these commands need. */
export interface SessionView {
  readonly baseUrl: string;
  readonly username: string;
  readonly user?: UserView | null | undefined;
}

export interface SessionState {
  current: SessionView;
}

export interface TaskSheet {
  readonly project_id: number;
  readonly unit_id: number;
  readonly task_definition_id: number;
  readonly task: string;
  /** UNIT-TASK.pdf, the name `ontrack tasks get` saves it under. */
  readonly name: string;
  readonly bytes: Uint8Array;
}

/** A task's resources or a unit's resource archive: staff-provided files, as bytes with a name. */
export interface ResourceFile {
  readonly project_id: number;
  readonly unit_id: number;
  readonly task_definition_id?: number;
  readonly task?: string;
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly content_type?: string;
}

/**
 * Reads the files a submission uploads, in the order of the task's upload requirements. Only a
 * host with a file system has one: the CLI passes `prepareUploads`, a Worker passes nothing.
 */
export type UploadReader = (paths: readonly string[], requirements: readonly UploadRequirement[]) => Promise<PreparedUpload[]>;

export interface ChatSendConfirmation {
  readonly projectId: number;
  readonly taskDefinitionId: number;
  readonly task: string;
  readonly message: string;
}

export interface ResolvedProject {
  readonly projectId: number;
  readonly unitId: number;
}

export function selectedTask(snapshot: ProjectSnapshot, reference: string): { readonly row: TaskRow; readonly definition: TaskDefinition } {
  const row = assignedTask(snapshot, reference);
  const definition = row && (snapshot.defById
    ? snapshot.defById.get(row.task_definition_id)
    : snapshot.unit.task_definitions.find((candidate) => candidate.id === row.task_definition_id));
  if (!row || !definition) {
    throw new CliError("not_found", `Task ${reference} is not in project ${snapshot.project.id}. Use the abbreviation shown by \`ontrack tasks ${snapshot.project.id}\`.`);
  }
  return { row, definition };
}

export function assignedTask(snapshot: ProjectSnapshot, reference: string): TaskRow | undefined {
  const normalized = reference.trim().toLowerCase();
  const byAbbreviation = snapshot.taskByAbbr
    ? snapshot.taskByAbbr.get(normalized)
    : snapshot.tasks.find((task) => task.abbreviation.toLowerCase() === normalized);
  if (byAbbreviation) return byAbbreviation;
  const numericId = /^\d+$/u.test(normalized) ? Number(normalized) : undefined;
  if (numericId === undefined) return undefined;
  return snapshot.taskByDefId
    ? snapshot.taskByDefId.get(numericId)
    : snapshot.tasks.find((task) => task.task_definition_id === numericId);
}

export function selectedDownloadTask(
  snapshot: ProjectSnapshot,
  reference: string,
): { readonly abbreviation: string; readonly definition: TaskDefinition } {
  const assigned = assignedTask(snapshot, reference);
  let definition: TaskDefinition | undefined;
  if (assigned) {
    definition = snapshot.defById
      ? snapshot.defById.get(assigned.task_definition_id)
      : snapshot.unit.task_definitions.find((candidate) => candidate.id === assigned.task_definition_id);
  } else if (snapshot.tasks.length === 0) {
    const normalized = reference.trim().toLowerCase();
    definition = snapshot.defByAbbr
      ? snapshot.defByAbbr.get(normalized)
      : snapshot.unit.task_definitions.find((candidate) => candidate.abbreviation.toLowerCase() === normalized);
    if (!definition && /^\d+$/u.test(normalized)) {
      const numericId = Number(normalized);
      definition = snapshot.defById
        ? snapshot.defById.get(numericId)
        : snapshot.unit.task_definitions.find((candidate) => candidate.id === numericId);
    }
  }
  if (!definition) {
    throw new CliError("not_found", `Task ${reference} is not available in project ${snapshot.project.id}. Use an abbreviation shown by \`ontrack units show ${snapshot.project.id}\`.`);
  }
  return { abbreviation: definition.abbreviation, definition };
}

export function placeholderFile(filename: string | null): boolean {
  return filename?.toLowerCase() === "filenotfound.pdf";
}

export function isPdf(bytes: Uint8Array): boolean {
  return bytes.length >= 5
    && bytes[0] === 0x25
    && bytes[1] === 0x50
    && bytes[2] === 0x44
    && bytes[3] === 0x46
    && bytes[4] === 0x2d;
}

export function taskSheetTask(snapshot: ProjectSnapshot, reference: string): { readonly abbreviation: string; readonly definition: TaskDefinition } {
  const selected = selectedDownloadTask(snapshot, reference);
  if (selected.definition.has_task_sheet === false) {
    throw new CliError("upstream_api", `Task ${selected.abbreviation} has no task sheet.`);
  }
  return selected;
}

// Exact code first, then a unique substring of the code or the unit name.
// The site's unit list is the vocabulary; no code format is assumed.
function matchingProjects(projects: readonly ProjectSummary[], query: string): ProjectSummary[] {
  const exact: ProjectSummary[] = [];
  const partial: ProjectSummary[] = [];
  for (const project of projects) {
    const code = project.unit.code.toLowerCase();
    if (code === query) {
      exact.push(project);
    } else if (exact.length === 0 && (code.includes(query) || project.unit.name.toLowerCase().includes(query))) {
      partial.push(project);
    }
  }
  return exact.length > 0 ? exact : partial;
}

export class OnTrackService {
  constructor(
    protected readonly sessionState: SessionState,
    protected readonly client: OnTrackClient,
    protected readonly clock: Clock,
    protected readonly readUploads?: UploadReader,
  ) {}

  async resolveProjectTarget(reference: string, options?: { readonly live?: boolean }): Promise<ResolvedProject> {
    const query = reference.trim().toLowerCase();
    const loadActive = () => (options?.live ? this.loadProjectsLive(false) : this.loadProjectsForResolve(false));
    const active = matchingProjects(await loadActive(), query);
    if (active.length === 1) {
      const match = active[0]!;
      this.client.rememberProjectUnit(match.id, match.unit.id);
      return { projectId: match.id, unitId: match.unit.id };
    }
    if (active.length > 1) throw this.ambiguousProject(reference, active.map((project) => project.id));

    // Before falling back to archived/inactive projects, refresh the active project list live
    // if the miss came from a disk cache so a newly enrolled semester is never shadowed by an old one.
    if (!options?.live) {
      const liveActive = await this.refreshProjectsForResolve(false);
      if (liveActive) {
        const refreshedActive = matchingProjects(liveActive, query);
        if (refreshedActive.length === 1) {
          const match = refreshedActive[0]!;
          this.client.rememberProjectUnit(match.id, match.unit.id);
          return { projectId: match.id, unitId: match.unit.id };
        }
        if (refreshedActive.length > 1) throw this.ambiguousProject(reference, refreshedActive.map((project) => project.id));
      }
    }

    const loadAll = () => (options?.live ? this.loadProjectsLive(true) : this.loadProjectsForResolve(true));
    const everything = await loadAll();
    const all = matchingProjects(everything, query);
    if (all.length === 1) {
      const match = all[0]!;
      this.client.rememberProjectUnit(match.id, match.unit.id);
      return { projectId: match.id, unitId: match.unit.id };
    }
    if (all.length > 1) throw this.ambiguousProject(reference, all.map((project) => project.id));
    // If cached project list missed a newly enrolled unit, verify once against live API before failing.
    if (!options?.live) {
      const liveEverything = await this.refreshProjectsForResolve(true);
      if (liveEverything) {
        const liveAll = matchingProjects(liveEverything, query);
        if (liveAll.length === 1) {
          const match = liveAll[0]!;
          this.client.rememberProjectUnit(match.id, match.unit.id);
          return { projectId: match.id, unitId: match.unit.id };
        }
        if (liveAll.length > 1) throw this.ambiguousProject(reference, liveAll.map((project) => project.id));
        const knownLive = [...new Set(liveEverything.map((project) => project.unit.code))].join(", ");
        throw new CliError("not_found", `No unit matches ${reference.trim()}. Your units: ${knownLive || "none"}. Use \`ontrack units list --include-inactive\` for project IDs.`);
      }
    }
    const known = [...new Set(everything.map((project) => project.unit.code))].join(", ");
    throw new CliError("not_found", `No unit matches ${reference.trim()}. Your units: ${known || "none"}. Use \`ontrack units list --include-inactive\` for project IDs.`);
  }

  async resolveProject(reference: string, options?: { readonly live?: boolean }): Promise<number> {
    return (await this.resolveProjectTarget(reference, options)).projectId;
  }

  async user(): Promise<unknown> {
    // The identity below comes from cached session state, and api/auth/method is
    // unauthenticated, so one protected endpoint is read to prove the session is
    // still live. getProjects is memoized, so a later command reuses this answer.
    const [authMethod] = await Promise.all([
      this.client.getAuthMethod(),
      this.client.getProjects(true),
    ]);
    const session = this.sessionState.current;
    if (session.user) {
      return {
        ...userToJson(session.user),
        base_url: session.baseUrl,
        auth_method: authMethod.method,
      };
    }
    return {
      username: session.username,
      base_url: session.baseUrl,
      auth_method: authMethod.method,
    };
  }

  async authCheck(): Promise<unknown> {
    const [authMethod, projects, roles] = await Promise.all([
      this.client.getAuthMethod({ live: true }),
      this.client.getProjects(true, { live: true }),
      this.client.getRoles(false, { live: true }),
    ]);
    return {
      base_url: this.sessionState.current.baseUrl,
      username: this.sessionState.current.username,
      auth_method: authMethod.method,
      projects: projects.length,
      unit_roles: roles.length,
      cached_user: this.sessionState.current.user ? userToJson(this.sessionState.current.user) : null,
    };
  }

  async projects(options: { readonly includeInactive: boolean }): Promise<unknown> {
    return (await this.loadProjects(options.includeInactive)).map(projectSummaryToJson);
  }

  async project(projectId: number): Promise<unknown> {
    return snapshotToJson(await this.snapshot(projectId));
  }

  async tasks(projectId: number, options: { readonly statuses: readonly string[] }): Promise<unknown> {
    let tasks = (await this.snapshot(projectId)).tasks;
    if (options.statuses.length > 0) {
      const allowed = new Set(options.statuses);
      tasks = tasks.filter((task) => allowed.has(task.status));
    }
    return tasks.map((task) => ({ ...task }));
  }

  async taskShow(projectId: number, task: string): Promise<unknown> {
    const selected = selectedTask(await this.snapshot(projectId), task);
    return {
      ...selected.row,
      description: selected.definition.description,
      has_task_sheet: selected.definition.has_task_sheet,
      has_task_resources: selected.definition.has_task_resources,
      upload_requirements: selected.definition.upload_requirements,
    };
  }

  async chats(projectId: number, options: { readonly task?: string }): Promise<unknown> {
    const snapshot = await this.snapshot(projectId, options.task ? { live: true } : undefined);
    if (options.task) {
      const selected = selectedTask(snapshot, options.task);
      return this.loadTaskComments(projectId, selected.definition.id);
    }
    const unreadByTaskDefinition = new Map(
      snapshot.project.tasks.map((task) => [task.task_definition_id, task.num_new_comments ?? 0]),
    );
    return snapshot.tasks.map((row) => {
      return {
        task_definition_id: row.task_definition_id,
        task: row.abbreviation,
        name: row.name,
        status: row.status,
        unread_comments: unreadByTaskDefinition.get(row.task_definition_id) ?? 0,
      };
    });
  }

  async chatMarkRead(projectId: number, task: string): Promise<unknown> {
    const snapshot = await this.snapshot(projectId, { live: true });
    const selected = selectedTask(snapshot, task);
    const comments = await this.client.getTaskComments(projectId, selected.definition.id);
    await this.onProjectMutated(projectId, selected.definition.id);
    return {
      project_id: projectId,
      task_definition_id: selected.definition.id,
      task: selected.definition.abbreviation,
      comments: comments.length,
      marked_read: true,
    };
  }

  async prepareChatSend(projectId: number, task: string, message: string): Promise<ChatSendConfirmation> {
    const snapshot = await this.snapshot(projectId, { live: true });
    const selected = selectedTask(snapshot, task);
    return { projectId, taskDefinitionId: selected.definition.id, task: selected.definition.abbreviation, message };
  }

  async chatSend(plan: ChatSendConfirmation): Promise<unknown> {
    const comment = await this.client.addTaskComment(plan.projectId, plan.taskDefinitionId, plan.message);
    await this.onProjectMutated(plan.projectId, plan.taskDefinitionId);
    return {
      project_id: plan.projectId,
      task_definition_id: plan.taskDefinitionId,
      task: plan.task,
      comment_id: comment.id,
      message: comment.comment,
      created_at: comment.created_at,
    };
  }

  async roles(options: { readonly showAll: boolean }): Promise<unknown> {
    return (await this.client.getRoles(!options.showAll)).map(roleToJson);
  }

  async taskState(projectId: number, task: string, state: WritableTaskState): Promise<unknown> {
    const parsedState = writableTaskState(state);
    const snapshot = await this.snapshot(projectId, { live: true });
    const selected = selectedTask(snapshot, task);
    const updated = await this.client.updateTaskState(projectId, selected.definition.id, parsedState);
    if (updated.task_definition_id !== selected.definition.id || updated.status !== parsedState) {
      throw new CliError("upstream_contract", `OnTrack did not update task ${selected.definition.abbreviation} to ${parsedState}`);
    }
    await this.onProjectMutated(projectId, selected.definition.id);
    return {
      project_id: projectId,
      task_definition_id: selected.definition.id,
      task: selected.definition.abbreviation,
      previous_status: selected.row.status,
      status: updated.status,
    };
  }

  /** Resolves task sheet metadata without downloading the PDF bytes yet. */
  async taskSheetMeta(projectId: number, task: string): Promise<{
    readonly project_id: number;
    readonly unit_id: number;
    readonly unit_code: string;
    readonly task_definition_id: number;
    readonly task: string;
    readonly name: string;
  }> {
    const snapshot = await this.snapshot(projectId);
    const selected = taskSheetTask(snapshot, task);
    return {
      project_id: projectId,
      unit_id: snapshot.unit.id,
      unit_code: snapshot.unit.code,
      task_definition_id: selected.definition.id,
      task: selected.abbreviation,
      name: `${snapshot.unit.code}-${selected.abbreviation}.pdf`,
    };
  }

  /** Downloads and validates the task sheet PDF given already-resolved metadata. */
  async downloadValidatedTaskSheet(unitId: number, taskDefinitionId: number, abbreviation: string): Promise<DownloadResponse> {
    const download = await this.client.downloadTaskSheet(unitId, taskDefinitionId);
    if (placeholderFile(download.filename)) throw new CliError("upstream_api", `Task ${abbreviation} has no task sheet.`);
    if (download.contentType !== "application/pdf" || !isPdf(download.bytes)) {
      throw new CliError("upstream_contract", "OnTrack returned an invalid task sheet PDF");
    }
    return download;
  }

  /** The task sheet's PDF, for a reader that converts it itself. */
  async taskSheet(projectId: number, task: string): Promise<TaskSheet> {
    const snapshot = await this.snapshot(projectId);
    const selected = taskSheetTask(snapshot, task);
    const download = await this.downloadTaskSheet(snapshot, selected);
    return {
      project_id: projectId,
      unit_id: snapshot.unit.id,
      task_definition_id: selected.definition.id,
      task: selected.abbreviation,
      name: `${snapshot.unit.code}-${selected.abbreviation}.pdf`,
      bytes: download.bytes,
    };
  }

  /** The files staff attached to one task, as OnTrack serves them (usually a zip). */
  async taskResources(projectId: number, task: string): Promise<ResourceFile> {
    const snapshot = await this.snapshot(projectId);
    const selected = selectedDownloadTask(snapshot, task);
    if (selected.definition.has_task_resources === false) {
      throw new CliError("upstream_api", `Task ${selected.abbreviation} has no resources.`);
    }
    const download = await this.client.downloadTaskResources(snapshot.unit.id, selected.definition.id);
    if (placeholderFile(download.filename)) throw new CliError("upstream_api", `Task ${selected.abbreviation} has no resources.`);
    return {
      project_id: projectId,
      unit_id: snapshot.unit.id,
      task_definition_id: selected.definition.id,
      task: selected.abbreviation,
      name: download.filename ?? `${snapshot.unit.code}-${selected.abbreviation}-resources.zip`,
      bytes: download.bytes,
      ...(download.contentType ? { content_type: download.contentType } : {}),
    };
  }

  /** Every task sheet and resource of a unit, as the zip archive OnTrack builds. */
  async unitResources(projectId: number): Promise<ResourceFile> {
    const archive = await this.client.downloadProjectResources(projectId);
    return {
      project_id: archive.projectId,
      unit_id: archive.unitId,
      name: `ontrack-resources-${archive.projectId}.zip`,
      bytes: archive.bytes,
      content_type: "application/zip",
    };
  }

  /** Read and check the files for a submission without sending anything. */
  async prepareTaskSubmission(projectId: number, task: string, options: TaskSubmissionOptions): Promise<TaskSubmissionPlan> {
    if (!this.readUploads) {
      throw new CliError("usage", "Submitting needs local files; run it on the machine that holds them.");
    }
    const type = submissionType(options.type);
    const snapshot = await this.snapshot(projectId, { live: true });
    const selected = selectedTask(snapshot, task);
    const uploads = await this.readUploads(options.files, selected.definition.upload_requirements);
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

  protected async downloadTaskSheet(snapshot: ProjectSnapshot, selected: { readonly abbreviation: string; readonly definition: TaskDefinition }): Promise<DownloadResponse> {
    return this.downloadValidatedTaskSheet(snapshot.unit.id, selected.definition.id, selected.abbreviation);
  }

  protected loadProjects(includeInactive: boolean): Promise<ProjectSummary[]> {
    return this.client.getProjects(includeInactive);
  }

  protected loadProjectsLive(includeInactive: boolean): Promise<ProjectSummary[]> {
    return this.client.getProjects(includeInactive, { live: true });
  }

  protected loadProjectsForResolve(includeInactive: boolean): Promise<ProjectSummary[]> {
    return this.loadProjects(includeInactive);
  }

  protected async refreshProjectsForResolve(_includeInactive: boolean): Promise<ProjectSummary[] | undefined> {
    return undefined;
  }

  protected loadProject(projectId: number, options?: { readonly live?: boolean }): Promise<Project> {
    return this.client.getProject(projectId, options);
  }

  protected loadUnit(unitId: number, options?: { readonly live?: boolean }): Promise<Unit> {
    return this.client.getUnit(unitId, options);
  }

  protected loadTaskComments(projectId: number, taskDefinitionId: number): Promise<TaskComment[]> {
    return this.client.getTaskComments(projectId, taskDefinitionId);
  }

  protected async onProjectMutated(_projectId: number, _taskDefinitionId?: number): Promise<void> {}

  protected async resolveKnownUnitId(projectId: number): Promise<number | undefined> {
    return this.client.knownUnitId(projectId);
  }

  protected async snapshot(projectId: number, options?: { readonly live?: boolean }): Promise<ProjectSnapshot> {
    const knownUnitId = await this.resolveKnownUnitId(projectId);
    let project: Project;
    let unit: Unit;
    if (knownUnitId !== undefined) {
      const [projectResult, unitResult] = await Promise.allSettled([
        this.loadProject(projectId, options),
        this.loadUnit(knownUnitId, options),
      ]);
      if (projectResult.status === "rejected") throw projectResult.reason;
      project = projectResult.value;
      if (unitResult.status === "fulfilled" && unitResult.value.id === project.unit.id) {
        unit = unitResult.value;
      } else if (project.unit.id !== knownUnitId) {
        unit = await this.loadUnit(project.unit.id, options);
      } else if (unitResult.status === "rejected") {
        throw unitResult.reason;
      } else {
        unit = unitResult.value;
      }
    } else {
      project = await this.loadProject(projectId, options);
      unit = await this.loadUnit(project.unit.id, options);
    }
    return buildProjectSnapshot(
      { ...project, flexible_dates: unit.allow_flexible_dates ?? project.flexible_dates },
      unit,
      this.clock,
    );
  }

  private ambiguousProject(reference: string, projectIds: readonly number[]): CliError {
    const ids = [...new Set(projectIds)].sort((left, right) => left - right);
    return new CliError("usage", `Unit ${reference.trim()} matches multiple projects: ${ids.join(", ")}. Use a project ID.`);
  }
}
