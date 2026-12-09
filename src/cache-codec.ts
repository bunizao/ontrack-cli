import { CivilDate, Instant } from "./time.js";
import type { GradeDefinition } from "./grades.js";
import type { Project, ProjectSummary, Task, TaskDefinition, Unit, UnitSummary, UploadRequirement } from "./types.js";

// Runtime-neutral JSON codec for caching parsed Project, Unit, and ProjectSummary
// values without losing CivilDate/Instant instances or grade override maps.

function dateText(value: { toString(): string } | null | undefined): string | null {
  return value ? value.toString() : null;
}

function parseOptionalDate(value: unknown): CivilDate | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new TypeError("invalid cached date");
  return CivilDate.parse(value);
}

function parseOptionalInstant(value: unknown): Instant | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new TypeError("invalid cached instant");
  return Instant.parse(value);
}

function encodeUnitSummary(unit: UnitSummary): Record<string, unknown> {
  return {
    id: unit.id,
    code: unit.code,
    name: unit.name,
    my_role: unit.my_role ?? null,
    start_date: dateText(unit.start_date),
    end_date: dateText(unit.end_date),
    active: unit.active ?? null,
    allow_flexible_dates: unit.allow_flexible_dates ?? null,
  };
}

function decodeUnitSummary(raw: unknown): UnitSummary {
  const data = raw as Record<string, unknown>;
  if (typeof data?.id !== "number" || typeof data.code !== "string" || typeof data.name !== "string") {
    throw new TypeError("invalid cached unit summary");
  }
  return {
    id: data.id,
    code: data.code,
    name: data.name,
    my_role: (data.my_role as string | null) ?? null,
    start_date: parseOptionalDate(data.start_date),
    end_date: parseOptionalDate(data.end_date),
    active: (data.active as boolean | null) ?? null,
    allow_flexible_dates: (data.allow_flexible_dates as boolean | null) ?? null,
  };
}

export function encodeProjectSummaries(projects: readonly ProjectSummary[]): unknown[] {
  return projects.map((project) => ({
    id: project.id,
    unit: encodeUnitSummary(project.unit),
    target_grade: project.target_grade,
    portfolio_available: project.portfolio_available,
    user_id: project.user_id,
    unit_id: project.unit_id,
  }));
}

export function decodeProjectSummaries(raw: unknown): ProjectSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  try {
    return raw.map((item): ProjectSummary => {
      const data = item as Record<string, unknown>;
      if (typeof data?.id !== "number") throw new TypeError("invalid cached project");
      return {
        id: data.id,
        unit: decodeUnitSummary(data.unit),
        target_grade: (data.target_grade as number | null) ?? null,
        portfolio_available: (data.portfolio_available as boolean | null) ?? null,
        user_id: (data.user_id as number | null) ?? null,
        unit_id: (data.unit_id as number | null) ?? null,
      };
    });
  } catch {
    return undefined;
  }
}

function encodeDateMap(map: Readonly<Record<string, CivilDate>>): Record<string, string> {
  const encoded: Record<string, string> = {};
  for (const [key, value] of Object.entries(map)) {
    encoded[key] = value.toString();
  }
  return encoded;
}

function decodeDateMap(raw: unknown): Record<string, CivilDate> {
  const decoded: Record<string, CivilDate> = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return decoded;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") throw new TypeError("invalid cached date map");
    decoded[key] = CivilDate.parse(value);
  }
  return decoded;
}

export function encodeUnit(unit: Unit): Record<string, unknown> {
  return {
    ...encodeUnitSummary(unit),
    description: unit.description ?? null,
    grade_definitions: unit.grade_definitions,
    task_definitions: unit.task_definitions.map((definition) => ({
      id: definition.id,
      abbreviation: definition.abbreviation,
      name: definition.name,
      description: definition.description,
      target_grade: definition.target_grade,
      start_date: dateText(definition.start_date),
      target_date: dateText(definition.target_date),
      due_date: dateText(definition.due_date),
      is_graded: definition.is_graded,
      max_quality_pts: definition.max_quality_pts,
      has_task_sheet: definition.has_task_sheet ?? null,
      has_task_resources: definition.has_task_resources ?? null,
      upload_requirements: definition.upload_requirements,
      grade_due_dates: encodeDateMap(definition.grade_due_dates),
      grade_start_dates: encodeDateMap(definition.grade_start_dates),
    })),
  };
}

export function decodeUnit(raw: unknown): Unit | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  try {
    const data = raw as Record<string, unknown>;
    const summary = decodeUnitSummary(data);
    if (!Array.isArray(data.grade_definitions) || !Array.isArray(data.task_definitions)) return undefined;
    const taskDefinitions = data.task_definitions.map((item): TaskDefinition => {
      const def = item as Record<string, unknown>;
      if (typeof def?.id !== "number" || typeof def.abbreviation !== "string" || typeof def.name !== "string") {
        throw new TypeError("invalid cached task definition");
      }
      return {
        id: def.id,
        abbreviation: def.abbreviation,
        name: def.name,
        description: (def.description as string | null) ?? null,
        target_grade: (def.target_grade as number | null) ?? null,
        start_date: parseOptionalDate(def.start_date),
        target_date: parseOptionalDate(def.target_date),
        due_date: parseOptionalDate(def.due_date),
        is_graded: (def.is_graded as boolean | null) ?? null,
        max_quality_pts: (def.max_quality_pts as number | null) ?? null,
        has_task_sheet: (def.has_task_sheet as boolean | null) ?? null,
        has_task_resources: (def.has_task_resources as boolean | null) ?? null,
        upload_requirements: Array.isArray(def.upload_requirements) ? def.upload_requirements as UploadRequirement[] : [],
        grade_due_dates: decodeDateMap(def.grade_due_dates),
        grade_start_dates: decodeDateMap(def.grade_start_dates),
      };
    });
    return {
      ...summary,
      description: (data.description as string | null) ?? null,
      grade_definitions: data.grade_definitions as GradeDefinition[],
      task_definitions: taskDefinitions,
    };
  } catch {
    return undefined;
  }
}

export function encodeProject(project: Project): Record<string, unknown> {
  return {
    id: project.id,
    unit: encodeUnitSummary(project.unit),
    target_grade: project.target_grade,
    submitted_grade: project.submitted_grade,
    compile_portfolio: project.compile_portfolio,
    portfolio_available: project.portfolio_available,
    uses_draft_learning_summary: project.uses_draft_learning_summary,
    flexible_dates: project.flexible_dates,
    special_consideration_days: project.special_consideration_days,
    tasks: project.tasks.map((task) => ({
      id: task.id,
      task_definition_id: task.task_definition_id,
      status: task.status,
      due_date: dateText(task.due_date),
      target_due_date: dateText(task.target_due_date),
      target_start_date: dateText(task.target_start_date),
      submission_date: dateText(task.submission_date),
      completion_date: dateText(task.completion_date),
      moved_to_discuss_at: dateText(task.moved_to_discuss_at),
      discuss_timeout_expiry_at: dateText(task.discuss_timeout_expiry_at),
      extensions: task.extensions,
      times_assessed: task.times_assessed,
      grade: task.grade,
      quality_pts: task.quality_pts,
      include_in_portfolio: task.include_in_portfolio,
      ...(task.num_new_comments === undefined ? {} : { num_new_comments: task.num_new_comments }),
    })),
  };
}

export function decodeProject(raw: unknown): Project | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  try {
    const data = raw as Record<string, unknown>;
    if (typeof data.id !== "number" || typeof data.flexible_dates !== "boolean" || typeof data.special_consideration_days !== "number" || !Array.isArray(data.tasks)) {
      return undefined;
    }
    const unit = decodeUnitSummary(data.unit);
    const tasks = data.tasks.map((item): Task => {
      const task = item as Record<string, unknown>;
      if (typeof task?.id !== "number" || typeof task.task_definition_id !== "number" || typeof task.status !== "string") {
        throw new TypeError("invalid cached task");
      }
      return {
        id: task.id,
        task_definition_id: task.task_definition_id,
        status: task.status,
        due_date: parseOptionalDate(task.due_date),
        target_due_date: parseOptionalDate(task.target_due_date),
        target_start_date: parseOptionalDate(task.target_start_date),
        submission_date: parseOptionalDate(task.submission_date),
        completion_date: parseOptionalDate(task.completion_date),
        moved_to_discuss_at: parseOptionalInstant(task.moved_to_discuss_at),
        discuss_timeout_expiry_at: parseOptionalInstant(task.discuss_timeout_expiry_at),
        extensions: (task.extensions as number | null) ?? null,
        times_assessed: (task.times_assessed as number | null) ?? null,
        grade: (task.grade as number | null) ?? null,
        quality_pts: (task.quality_pts as number | null) ?? null,
        include_in_portfolio: (task.include_in_portfolio as boolean | null) ?? null,
        ...(typeof task.num_new_comments === "number" ? { num_new_comments: task.num_new_comments } : {}),
      };
    });
    return {
      id: data.id,
      unit,
      target_grade: (data.target_grade as number | null) ?? null,
      submitted_grade: (data.submitted_grade as number | null) ?? null,
      compile_portfolio: (data.compile_portfolio as boolean | null) ?? null,
      portfolio_available: (data.portfolio_available as boolean | null) ?? null,
      uses_draft_learning_summary: (data.uses_draft_learning_summary as boolean | null) ?? null,
      flexible_dates: data.flexible_dates,
      special_consideration_days: data.special_consideration_days,
      tasks,
    };
  } catch {
    return undefined;
  }
}
