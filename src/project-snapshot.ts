import { gradeLabelMap } from "./grades.js";
import { isFinalStatus, statusLabel } from "./status.js";
import type { Clock, CivilDate } from "./time.js";
import type { Project, Task, TaskDefinition, Unit } from "./types.js";

export interface TaskRow {
  readonly id: number;
  readonly task_definition_id: number;
  readonly abbreviation: string;
  readonly name: string;
  readonly status: string;
  readonly status_label: string;
  readonly target_grade: number | null;
  readonly target_grade_label: string;
  readonly start_date: string | null;
  readonly target_date: string | null;
  readonly target_start_date: string | null;
  readonly target_due_date: string | null;
  readonly due_date: string | null;
  readonly deadline: string | null;
  readonly submission_date: string | null;
  readonly completion_date: string | null;
  readonly moved_to_discuss_at: string | null;
  readonly discuss_timeout_expiry_at: string | null;
  readonly extensions: number | null;
  readonly grade: number | null;
  readonly grade_label: string;
  readonly quality_pts: number | null;
  readonly include_in_portfolio: boolean | null;
  readonly is_overdue: boolean;
  readonly is_discuss_overdue: boolean;
}

export interface ProjectSnapshot {
  readonly project: Project;
  readonly unit: Unit;
  readonly tasks: readonly TaskRow[];
  readonly taskByAbbr?: ReadonlyMap<string, TaskRow>;
  readonly taskByDefId?: ReadonlyMap<number, TaskRow>;
  readonly defById?: ReadonlyMap<number, TaskDefinition>;
  readonly defByAbbr?: ReadonlyMap<string, TaskDefinition>;
}

function effectiveDue(
  flexibleDates: boolean,
  targetGradeKey: string,
  task: Task,
  definition: TaskDefinition | undefined,
): CivilDate | null {
  if (flexibleDates) {
    if (task.target_due_date) return task.target_due_date;
    const gradeDate = definition?.grade_due_dates[targetGradeKey];
    if (gradeDate) return gradeDate;
  }
  return task.due_date ?? definition?.target_date ?? null;
}

function effectiveStart(
  flexibleDates: boolean,
  targetGradeKey: string,
  task: Task,
  definition: TaskDefinition | undefined,
): CivilDate | null {
  if (flexibleDates) {
    if (task.target_start_date) return task.target_start_date;
    const gradeStart = definition?.grade_start_dates[targetGradeKey];
    if (gradeStart) return gradeStart;
  }
  const base = definition?.start_date ?? null;
  if (base && task.extensions !== null && task.extensions < 0) {
    return base.addDays(task.extensions * 7);
  }
  return base;
}

function text(value: { toString(): string } | null | undefined): string | null {
  return value?.toString() ?? null;
}

export function buildProjectSnapshot(project: Project, unit: Unit, clock: Clock): ProjectSnapshot {
  const defById = new Map<number, TaskDefinition>();
  const defByAbbr = new Map<string, TaskDefinition>();
  for (const definition of unit.task_definitions) {
    defById.set(definition.id, definition);
    const abbrKey = definition.abbreviation.toLowerCase();
    if (!defByAbbr.has(abbrKey)) defByAbbr.set(abbrKey, definition);
  }
  const gradeLabels = gradeLabelMap(unit.grade_definitions);
  const flexibleDates = project.flexible_dates;
  const targetGradeKey = flexibleDates ? String(project.target_grade) : "";
  const specialConsiderationDays = project.special_consideration_days;
  const scheduled = new Array<{ due: CivilDate | null; row: TaskRow }>(project.tasks.length);
  for (let index = 0; index < project.tasks.length; index += 1) {
    const task = project.tasks[index]!;
    const definition = defById.get(task.task_definition_id);
    const due = effectiveDue(flexibleDates, targetGradeKey, task, definition);
    const start = effectiveStart(flexibleDates, targetGradeKey, task, definition);
    const deadline = due === null ? null : due.addDays(specialConsiderationDays);
    const targetGrade = definition?.target_grade ?? null;
    const grade = task.grade;
    scheduled[index] = {
      due,
      row: {
        id: task.id,
        task_definition_id: task.task_definition_id,
        abbreviation: definition?.abbreviation ?? `TD-${task.task_definition_id}`,
        name: definition?.name ?? "Unknown task",
        status: task.status,
        status_label: statusLabel(task.status),
        target_grade: targetGrade,
        target_grade_label: targetGrade === null ? "-" : (gradeLabels.get(targetGrade) ?? String(targetGrade)),
        start_date: text(start),
        target_date: text(definition?.target_date),
        target_start_date: text(task.target_start_date),
        target_due_date: text(task.target_due_date),
        due_date: text(due),
        deadline: text(deadline),
        submission_date: text(task.submission_date),
        completion_date: text(task.completion_date),
        moved_to_discuss_at: text(task.moved_to_discuss_at),
        discuss_timeout_expiry_at: text(task.discuss_timeout_expiry_at),
        extensions: task.extensions,
        grade,
        grade_label: grade === null ? "-" : (gradeLabels.get(grade) ?? String(grade)),
        quality_pts: task.quality_pts,
        include_in_portfolio: task.include_in_portfolio,
        is_overdue: Boolean(deadline && deadline.compare(clock.today) < 0 && !isFinalStatus(task.status)),
        is_discuss_overdue: Boolean(task.discuss_timeout_expiry_at && task.discuss_timeout_expiry_at.compare(clock.now) < 0),
      },
    };
  }
  scheduled.sort((left, right) => {
    const dueOrder = left.due === null
      ? right.due === null ? 0 : 1
      : right.due === null ? -1 : left.due.compare(right.due);
    if (dueOrder !== 0) return dueOrder;
    const abbreviationOrder = left.row.abbreviation < right.row.abbreviation
      ? -1
      : left.row.abbreviation > right.row.abbreviation ? 1 : 0;
    return abbreviationOrder || left.row.id - right.row.id;
  });
  const tasks = new Array<TaskRow>(scheduled.length);
  const taskByAbbr = new Map<string, TaskRow>();
  const taskByDefId = new Map<number, TaskRow>();
  for (let index = 0; index < scheduled.length; index += 1) {
    const row = scheduled[index]!.row;
    tasks[index] = row;
    const abbrKey = row.abbreviation.toLowerCase();
    if (!taskByAbbr.has(abbrKey)) taskByAbbr.set(abbrKey, row);
    if (!taskByDefId.has(row.task_definition_id)) taskByDefId.set(row.task_definition_id, row);
  }
  return { project, unit, tasks, taskByAbbr, taskByDefId, defById, defByAbbr };
}
