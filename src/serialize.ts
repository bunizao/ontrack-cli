import type { ProjectSnapshot } from "./project-snapshot.js";
import type { Project, ProjectSummary, Task, TaskDefinition, Unit, UnitRole, UnitSummary, UserView } from "./types.js";

function text(value: { toString(): string } | null | undefined): string | null {
  return value?.toString() ?? null;
}

export function userToJson(user: UserView): Record<string, unknown> {
  return {
    id: user.id,
    username: user.username,
    first_name: user.first_name,
    last_name: user.last_name,
    email: user.email,
    nickname: user.nickname,
  };
}

export function unitSummaryToJson(unit: UnitSummary): Record<string, unknown> {
  return {
    id: unit.id,
    code: unit.code,
    name: unit.name,
    my_role: unit.my_role ?? null,
    start_date: text(unit.start_date),
    end_date: text(unit.end_date),
    active: unit.active ?? null,
  };
}

export function taskToJson(task: Task): Record<string, unknown> {
  return {
    id: task.id,
    task_definition_id: task.task_definition_id,
    status: task.status,
    due_date: text(task.due_date),
    target_due_date: text(task.target_due_date),
    target_start_date: text(task.target_start_date),
    submission_date: text(task.submission_date),
    completion_date: text(task.completion_date),
    moved_to_discuss_at: text(task.moved_to_discuss_at),
    discuss_timeout_expiry_at: text(task.discuss_timeout_expiry_at),
    extensions: task.extensions,
    times_assessed: task.times_assessed,
    grade: task.grade,
    quality_pts: task.quality_pts,
    include_in_portfolio: task.include_in_portfolio,
  };
}

export function taskDefinitionToJson(definition: TaskDefinition): Record<string, unknown> {
  return {
    id: definition.id,
    abbreviation: definition.abbreviation,
    name: definition.name,
    description: definition.description,
    target_grade: definition.target_grade,
    start_date: text(definition.start_date),
    target_date: text(definition.target_date),
    due_date: text(definition.due_date),
    is_graded: definition.is_graded,
    max_quality_pts: definition.max_quality_pts,
  };
}

export function projectSummaryToJson(project: ProjectSummary): Record<string, unknown> {
  return {
    id: project.id,
    unit: unitSummaryToJson(project.unit),
    target_grade: project.target_grade,
    portfolio_available: project.portfolio_available,
    user_id: project.user_id,
    unit_id: project.unit_id,
  };
}

export function projectToJson(project: Project): Record<string, unknown> {
  return {
    id: project.id,
    unit: unitSummaryToJson(project.unit),
    target_grade: project.target_grade,
    submitted_grade: project.submitted_grade,
    compile_portfolio: project.compile_portfolio,
    portfolio_available: project.portfolio_available,
    uses_draft_learning_summary: project.uses_draft_learning_summary,
    tasks: project.tasks.map(taskToJson),
  };
}

export function unitToJson(unit: Unit): Record<string, unknown> {
  return {
    summary: unitSummaryToJson(unit),
    description: unit.description ?? null,
    task_definitions: unit.task_definitions.map(taskDefinitionToJson),
  };
}

export function roleToJson(role: UnitRole): Record<string, unknown> {
  return {
    id: role.id,
    role: role.role,
    unit: unitSummaryToJson(role.unit),
    user: role.user ? userToJson(role.user) : null,
  };
}

export function snapshotToJson(snapshot: ProjectSnapshot): Record<string, unknown> {
  return {
    project: projectToJson(snapshot.project),
    unit: unitToJson(snapshot.unit),
    tasks: snapshot.tasks.map((task) => ({ ...task })),
  };
}

// Compact & deduplicated serializers for MCP tool responses and opt-in CLI `--compact`.
// Legacy CLI JSON serializers above stay byte-for-byte intact for golden fixtures.

const DEFAULT_FALSE_KEYS = new Set([
  "is_overdue",
  "is_discuss_overdue",
  "compile_portfolio",
  "uses_draft_learning_summary",
  "has_attachment",
  "is_new",
]);

const DEFAULT_DASH_KEYS = new Set(["grade_label", "target_grade_label"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Recursively removes null/undefined fields and known zero-information default values. */
export function stripNullDefaults(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripNullDefaults(item));
  }
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === null || item === undefined) continue;
    if (item === false && DEFAULT_FALSE_KEYS.has(key)) continue;
    if (item === "-" && DEFAULT_DASH_KEYS.has(key)) continue;
    if (key === "extensions" && item === 0) continue;
    if (key === "quality_pts" && item === -1) continue;
    out[key] = stripNullDefaults(item);
  }
  return out;
}

/** Compacts a single TaskRow or taskShow payload without dropping any non-default or distinct date field. */
export function compactTaskRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  for (const [key, item] of Object.entries(row)) {
    if (item === null || item === undefined) continue;
    if (item === false && DEFAULT_FALSE_KEYS.has(key)) continue;
    if (item === "-" && DEFAULT_DASH_KEYS.has(key)) continue;
    if (key === "extensions" && item === 0) continue;
    if (key === "quality_pts" && item === -1) continue;
    if (key === "description" && item === "") continue;
    if (key === "upload_requirements" && Array.isArray(item) && item.length === 0) continue;
    out[key] = stripNullDefaults(item);
  }
  return out;
}

/**
 * Deduplicates `snapshotToJson()` for MCP `unit` / CLI `--compact`:
 * merges `{ project, unit, tasks }` without repeating `project.tasks`, `unit.task_definitions`,
 * or `project.unit`, while preserving all non-default definition metadata, raw task fields,
 * `project.unit.my_role` fallbacks, and any unassigned `task_definitions`.
 */
export function serializeMcpUnit(raw: unknown): unknown {
  if (!isPlainRecord(raw)) return stripNullDefaults(raw);
  const projectRaw = isPlainRecord(raw.project) ? raw.project : undefined;
  const unitRaw = isPlainRecord(raw.unit) ? raw.unit : undefined;
  const tasksRaw = Array.isArray(raw.tasks) ? raw.tasks : [];

  const rawTaskById = new Map<number, Record<string, unknown>>();
  if (projectRaw && Array.isArray(projectRaw.tasks)) {
    for (const item of projectRaw.tasks) {
      if (isPlainRecord(item) && typeof item.id === "number") {
        rawTaskById.set(item.id, item);
      }
    }
  }

  const defList = unitRaw && Array.isArray(unitRaw.task_definitions)
    ? unitRaw.task_definitions.filter(isPlainRecord)
    : [];
  const defById = new Map<number, Record<string, unknown>>();
  for (const def of defList) {
    if (typeof def.id === "number") defById.set(def.id, def);
  }

  const projectMeta: Record<string, unknown> = {};
  if (projectRaw) {
    for (const [key, item] of Object.entries(projectRaw)) {
      if (key === "tasks" || key === "unit") continue;
      if (item === null || item === undefined) continue;
      if (item === false && DEFAULT_FALSE_KEYS.has(key)) continue;
      projectMeta[key] = stripNullDefaults(item);
    }
  }

  const projectUnit = projectRaw && isPlainRecord(projectRaw.unit)
    ? (stripNullDefaults(projectRaw.unit) as Record<string, unknown>)
    : {};
  const detailUnit = unitRaw && isPlainRecord(unitRaw.summary)
    ? (stripNullDefaults(unitRaw.summary) as Record<string, unknown>)
    : {};
  const unitMeta: Record<string, unknown> = { ...projectUnit, ...detailUnit };
  if (unitRaw && typeof unitRaw.description === "string" && unitRaw.description.trim()) {
    unitMeta.description = unitRaw.description;
  }

  const matchedDefIds = new Set<number>();
  const tasks = tasksRaw.map((item) => {
    if (!isPlainRecord(item)) return item;
    const compacted = compactTaskRow(item);
    if (typeof item.task_definition_id === "number") {
      matchedDefIds.add(item.task_definition_id);
      const def = defById.get(item.task_definition_id);
      if (def) {
        if (typeof def.description === "string" && def.description.length > 0 && compacted.description === undefined) {
          compacted.description = def.description;
        }
        if (typeof def.is_graded === "boolean" && compacted.is_graded === undefined) {
          compacted.is_graded = def.is_graded;
        }
        if (typeof def.max_quality_pts === "number" && compacted.max_quality_pts === undefined) {
          compacted.max_quality_pts = def.max_quality_pts;
        }
        if (Array.isArray(def.upload_requirements) && def.upload_requirements.length > 0 && compacted.upload_requirements === undefined) {
          compacted.upload_requirements = stripNullDefaults(def.upload_requirements);
        }
        if (typeof def.due_date === "string" && def.due_date !== compacted.due_date) {
          compacted.definition_due_date = def.due_date;
        }
        if (typeof def.start_date === "string" && def.start_date !== compacted.start_date) {
          compacted.definition_start_date = def.start_date;
        }
      }
    }
    if (typeof item.id === "number") {
      const rawTask = rawTaskById.get(item.id);
      if (rawTask) {
        if (typeof rawTask.times_assessed === "number" && rawTask.times_assessed > 0) {
          compacted.times_assessed = rawTask.times_assessed;
        }
        if (typeof rawTask.due_date === "string" && rawTask.due_date !== compacted.due_date) {
          compacted.task_due_date = rawTask.due_date;
        }
      }
    }
    return compacted;
  });

  const result: Record<string, unknown> = {
    project: projectMeta,
    unit: unitMeta,
    tasks,
  };

  // Preserve any task definitions not assigned in project.tasks so no definitions are ever dropped.
  const unassigned = defList.filter((def) => typeof def.id !== "number" || !matchedDefIds.has(def.id));
  if (unassigned.length > 0) {
    result.task_definitions = unassigned.map((item) => compactTaskRow(item));
  }
  return result;
}

export function serializeMcpTasks(raw: unknown): unknown {
  if (!Array.isArray(raw)) return stripNullDefaults(raw);
  return raw.map((item) => (isPlainRecord(item) ? compactTaskRow(item) : item));
}

export function serializeMcpTask(raw: unknown): unknown {
  return isPlainRecord(raw) ? compactTaskRow(raw) : stripNullDefaults(raw);
}

export function serializeMcpChats(raw: unknown, options?: { readonly unreadOnly?: boolean }): unknown {
  if (!Array.isArray(raw)) return stripNullDefaults(raw);
  const filtered = options?.unreadOnly
    ? raw.filter((item) => isPlainRecord(item) && typeof item.unread_comments === "number" && item.unread_comments > 0)
    : raw;
  return filtered.map((item) => stripNullDefaults(item));
}

function formatPerson(person: Record<string, unknown>): string {
  const name = [person.first_name, person.last_name]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join(" ")
    .trim();
  const email = typeof person.email === "string" && person.email.trim().length > 0 ? person.email.trim() : "";
  if (name && email) return `${name} <${email}>`;
  return name || email || String(person.id ?? "unknown");
}

/**
 * Deduplicates repeated `author`/`recipient` metadata across comments into a shared `people` map
 * and omits default null/false fields while preserving all comment text, timestamps, and flags.
 */
export function serializeMcpChat(raw: unknown, options?: { readonly limit?: number }): unknown {
  if (!Array.isArray(raw)) return stripNullDefaults(raw);
  if (raw.length === 0) return [];

  const total = raw.length;
  const limit = options?.limit;
  const sliced = typeof limit === "number" && limit > 0 && raw.length > limit
    ? raw.slice(-limit)
    : raw;

  const people: Record<string, string> = {};
  let hasPeople = false;

  const comments = sliced.map((item) => {
    if (!isPlainRecord(item)) return item;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(item)) {
      if (value === null || value === undefined) continue;
      if (value === false && DEFAULT_FALSE_KEYS.has(key)) continue;
      if (key === "type" && value === "text") continue;
      if ((key === "author" || key === "recipient") && isPlainRecord(value) && typeof value.id === "number") {
        const idKey = String(value.id);
        if (!Object.hasOwn(people, idKey)) {
          people[idKey] = formatPerson(value);
          hasPeople = true;
        }
        out[`${key}_id`] = value.id;
        continue;
      }
      out[key] = stripNullDefaults(value);
    }
    return out;
  });

  return {
    ...(hasPeople ? { people } : {}),
    ...(sliced.length < total ? { total, shown: sliced.length } : {}),
    comments,
  };
}

/** Compacts CLI JSON payloads when `--compact` is explicitly requested. */
export function compactCliValue(value: unknown, commandPath?: string): unknown {
  if (commandPath === "courses show") return serializeMcpUnit(value);
  if (commandPath === "tasks list") return serializeMcpTasks(value);
  if (commandPath === "tasks show") return serializeMcpTask(value);
  if (commandPath === "chats read") return serializeMcpChat(value);
  return stripNullDefaults(value);
}
