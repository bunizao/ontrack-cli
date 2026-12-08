import { CliError } from "./errors.js";
import { HttpClient, type ConditionalDownloadResponse, type DownloadResponse } from "./http.js";
import { readProject, readProjects, readRoles, readTaskComment, readTaskComments, readTaskUpdate, readUnit } from "./readers.js";
import type { Project, ProjectSummary, TaskComment, TaskUpdate, Unit, UnitRole } from "./types.js";
import type { PreparedUpload } from "./types.js";
import type { WritableTaskState } from "./status.js";

export interface ProjectResourcesArchive {
  readonly projectId: number;
  readonly unitId: number;
  readonly bytes: Uint8Array;
}

function isZip(bytes: Uint8Array): boolean {
  if (bytes.length < 22) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const firstPossibleOffset = Math.max(0, bytes.length - 22 - 0xffff);
  for (let offset = bytes.length - 22; offset >= firstPossibleOffset; offset -= 1) {
    if (view.getUint32(offset, true) !== 0x06054b50) continue;
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + 22 + commentLength !== bytes.length) continue;
    const disk = view.getUint16(offset + 4, true);
    const centralDisk = view.getUint16(offset + 6, true);
    const diskEntries = view.getUint16(offset + 8, true);
    const entries = view.getUint16(offset + 10, true);
    const centralSize = view.getUint32(offset + 12, true);
    const centralOffset = view.getUint32(offset + 16, true);
    if (disk !== 0 || centralDisk !== 0 || diskEntries !== entries || centralOffset + centralSize !== offset) return false;
    if (entries === 0) return centralSize === 0;
    let cursor = centralOffset;
    for (let entry = 0; entry < entries; entry += 1) {
      if (cursor + 46 > offset || view.getUint32(cursor, true) !== 0x02014b50) return false;
      const nameLength = view.getUint16(cursor + 28, true);
      const extraLength = view.getUint16(cursor + 30, true);
      const entryCommentLength = view.getUint16(cursor + 32, true);
      const localOffset = view.getUint32(cursor + 42, true);
      if (localOffset + 30 > centralOffset || view.getUint32(localOffset, true) !== 0x04034b50) return false;
      cursor += 46 + nameLength + extraLength + entryCommentLength;
    }
    return cursor === offset;
  }
  return false;
}

export interface AuthMethod {
  readonly method: string;
  readonly redirect_to?: string | null;
}

interface MemoSlot<T> {
  readonly promise: Promise<T>;
  settled: boolean;
  seeded?: boolean;
}

export class OnTrackClient {
  constructor(private readonly http: HttpClient) {}

  // Resolving a unit reads the list, and so does the command that follows; one
  // process is short enough that reading it twice is only a wasted round trip.
  private readonly projectsByScope = new Map<boolean, MemoSlot<ProjectSummary[]>>();
  // In-flight deduplication only for mutable project/unit/role/auth endpoints so a reused
  // client coalesces concurrent fetches without serving stale settled server state forever.
  private readonly inflightProjects = new Map<number, Promise<Project>>();
  private readonly inflightUnits = new Map<number, Promise<Unit>>();
  private readonly inflightRoles = new Map<boolean, Promise<UnitRole[]>>();
  private readonly unitIdByProject = new Map<number, number>();
  private seededAuthMethod: Promise<AuthMethod> | undefined;
  private inflightAuthMethod: Promise<AuthMethod> | undefined;

  knownUnitId(projectId: number): number | undefined {
    return this.unitIdByProject.get(projectId);
  }

  rememberProjectUnit(projectId: number, unitId: number): void {
    this.unitIdByProject.set(projectId, unitId);
  }

  seedProjects(includeInactive: boolean, projects: ProjectSummary[]): void {
    for (const project of projects) this.unitIdByProject.set(project.id, project.unit.id);
    if (!this.projectsByScope.has(includeInactive)) {
      this.projectsByScope.set(includeInactive, { promise: Promise.resolve(projects), settled: true, seeded: true });
    }
  }

  seedProject(project: Project): void {
    this.unitIdByProject.set(project.id, project.unit.id);
  }

  seedUnit(_unit: Unit): void {}

  seedAuthMethod(method: AuthMethod | Promise<AuthMethod | undefined>): void {
    if (this.seededAuthMethod || this.inflightAuthMethod) return;
    if (method instanceof Promise) {
      this.seededAuthMethod = method.then((resolved) => resolved ?? this.fetchAuthMethod());
    } else {
      this.seededAuthMethod = Promise.resolve(method);
    }
  }

  invalidateProjects(): void {
    this.projectsByScope.clear();
  }

  invalidateProject(projectId: number): void {
    this.inflightProjects.delete(projectId);
  }

  async getProjects(includeInactive = false, options?: { readonly live?: boolean }): Promise<ProjectSummary[]> {
    const existing = this.projectsByScope.get(includeInactive);
    if (existing && (!options?.live || !existing.settled)) {
      return existing.promise;
    }
    const slot: MemoSlot<ProjectSummary[]> = {
      promise: this.http.request("api/projects", { query: { include_inactive: includeInactive } })
        .then((raw) => {
          const projects = readProjects(raw);
          for (const project of projects) this.unitIdByProject.set(project.id, project.unit.id);
          slot.settled = true;
          return projects;
        })
        .catch((error: unknown) => {
          if (this.projectsByScope.get(includeInactive) === slot) this.projectsByScope.delete(includeInactive);
          throw error;
        }),
      settled: false,
    };
    this.projectsByScope.set(includeInactive, slot);
    return slot.promise;
  }

  async getProject(id: number, options?: { readonly live?: boolean }): Promise<Project> {
    if (!options?.live) {
      const existing = this.inflightProjects.get(id);
      if (existing) return existing;
    }
    const pending = this.http.request(`api/projects/${id}`)
      .then((raw) => {
        const project = readProject(raw);
        this.unitIdByProject.set(project.id, project.unit.id);
        return project;
      })
      .catch((error: unknown) => {
        if (error instanceof CliError && error.statusCode === 403) {
          throw new CliError(
            "upstream_api",
            `Project ${id} is not accessible. Project arguments use the id from \`ontrack projects --include-inactive\`, not list positions.`,
            403,
          );
        }
        throw error;
      })
      .finally(() => {
        if (this.inflightProjects.get(id) === pending) this.inflightProjects.delete(id);
      });
    this.inflightProjects.set(id, pending);
    return pending;
  }

  async getUnit(id: number, options?: { readonly live?: boolean }): Promise<Unit> {
    if (!options?.live) {
      const existing = this.inflightUnits.get(id);
      if (existing) return existing;
    }
    const pending = this.http.request(`api/units/${id}`)
      .then(readUnit)
      .finally(() => {
        if (this.inflightUnits.get(id) === pending) this.inflightUnits.delete(id);
      });
    this.inflightUnits.set(id, pending);
    return pending;
  }

  async downloadProjectResources(projectId: number): Promise<ProjectResourcesArchive> {
    const project = await this.getProject(projectId);
    let bytes: Uint8Array;
    try {
      bytes = await this.http.download(`api/units/${project.unit.id}/all_resources`);
    } catch (error) {
      if (error instanceof CliError && error.statusCode === 401) {
        throw new CliError("upstream_api", `Resources for project ${projectId} are not accessible`, 401);
      }
      throw error;
    }
    if (!isZip(bytes)) {
      throw new CliError("upstream_contract", "OnTrack returned an invalid resource archive");
    }
    return { projectId, unitId: project.unit.id, bytes };
  }

  async downloadTaskSheet(unitId: number, taskDefinitionId: number): Promise<DownloadResponse> {
    return this.http.downloadFile(`api/units/${unitId}/task_definitions/${taskDefinitionId}/task_pdf`, {
      query: { as_attachment: true },
    });
  }

  async downloadTaskSheetConditional(
    unitId: number,
    taskDefinitionId: number,
    validators: { readonly etag?: string | null; readonly lastModified?: string | null },
  ): Promise<ConditionalDownloadResponse> {
    return this.http.downloadFileConditional(`api/units/${unitId}/task_definitions/${taskDefinitionId}/task_pdf`, {
      query: { as_attachment: true },
      ...validators,
    });
  }

  async downloadTaskResources(unitId: number, taskDefinitionId: number): Promise<DownloadResponse> {
    return this.http.downloadFile(`api/units/${unitId}/task_definitions/${taskDefinitionId}/task_resources`);
  }

  async getTaskComments(projectId: number, taskDefinitionId: number): Promise<TaskComment[]> {
    const comments = readTaskComments(await this.http.request(
      `api/projects/${projectId}/task_def_id/${taskDefinitionId}/comments`,
    ));
    this.inflightProjects.delete(projectId);
    return comments;
  }

  async updateTaskState(projectId: number, taskDefinitionId: number, state: WritableTaskState): Promise<TaskUpdate> {
    const updated = readTaskUpdate(await this.http.request(
      `api/projects/${projectId}/task_def_id/${taskDefinitionId}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trigger: state }),
      },
    ));
    this.inflightProjects.delete(projectId);
    return updated;
  }

  async addTaskComment(projectId: number, taskDefinitionId: number, message: string): Promise<TaskComment> {
    try {
      const comment = readTaskComment(await this.http.request(
        `api/projects/${projectId}/task_def_id/${taskDefinitionId}/comments`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
          body: new URLSearchParams({ comment: message }),
        },
      ));
      this.inflightProjects.delete(projectId);
      return comment;
    } catch (error) {
      if (error instanceof CliError && error.category === "upstream_api") {
        throw new CliError(
          "upstream_api",
          `Chat message was rejected by OnTrack${error.statusCode ? ` (HTTP ${error.statusCode})` : ""}`,
          error.statusCode,
        );
      }
      throw error;
    }
  }

  async submitTask(
    projectId: number,
    taskDefinitionId: number,
    uploads: readonly PreparedUpload[],
    options: { readonly type: string; readonly comment?: string; readonly acceptTiiEula?: boolean },
  ): Promise<TaskUpdate> {
    const form = new FormData();
    for (const upload of uploads) {
      form.append(upload.key, new Blob([upload.bytes.slice()], { type: upload.contentType }), upload.filename);
    }
    form.append("trigger", options.type);
    if (options.comment !== undefined) form.append("comment", options.comment);
    if (options.acceptTiiEula) form.append("accepted_tii_eula", "true");
    const response = await this.http.requestWithStatus(
      `api/projects/${projectId}/task_def_id/${taskDefinitionId}/submission`,
      { method: "POST", body: form },
    );
    if (response.status !== 201) {
      throw new CliError("upstream_contract", `OnTrack submission returned HTTP ${response.status}; expected HTTP 201`);
    }
    this.inflightProjects.delete(projectId);
    return readTaskUpdate(response.value);
  }

  async getRoles(activeOnly = true, options?: { readonly live?: boolean }): Promise<UnitRole[]> {
    if (!options?.live) {
      const existing = this.inflightRoles.get(activeOnly);
      if (existing) return existing;
    }
    const pending = this.http.request("api/unit_roles", {
      query: { active_only: activeOnly },
    })
      .then(readRoles)
      .finally(() => {
        if (this.inflightRoles.get(activeOnly) === pending) this.inflightRoles.delete(activeOnly);
      });
    this.inflightRoles.set(activeOnly, pending);
    return pending;
  }

  private fetchAuthMethod(): Promise<AuthMethod> {
    return this.http.request("api/auth/method").then((value): AuthMethod => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new CliError("upstream_contract", "auth method must be an object");
      }
      const method = Reflect.get(value, "method");
      const redirectTo = Reflect.get(value, "redirect_to");
      if (typeof method !== "string" || (redirectTo !== undefined && redirectTo !== null && typeof redirectTo !== "string")) {
        throw new CliError("upstream_contract", "auth method response is invalid");
      }
      return redirectTo === undefined ? { method } : { method, redirect_to: redirectTo };
    });
  }

  async getAuthMethod(options?: { readonly live?: boolean }): Promise<AuthMethod> {
    if (this.seededAuthMethod) {
      // Consume one-shot seeded discovery promise (e.g. from `doctor --live`) on first use.
      const seeded = this.seededAuthMethod;
      this.seededAuthMethod = undefined;
      const pending = seeded.finally(() => {
        if (this.inflightAuthMethod === pending) this.inflightAuthMethod = undefined;
      });
      this.inflightAuthMethod = pending;
      return pending;
    }
    if (!options?.live && this.inflightAuthMethod) {
      return this.inflightAuthMethod;
    }
    const pending = this.fetchAuthMethod().finally(() => {
      if (this.inflightAuthMethod === pending) this.inflightAuthMethod = undefined;
    });
    this.inflightAuthMethod = pending;
    return pending;
  }
}
