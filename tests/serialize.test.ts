import assert from "node:assert/strict";

import { compactTaskRow, serializeMcpUnit, taskDefinitionToJson, unitToJson } from "../src/serialize.js";
import { CivilDate } from "../src/time.js";

export function test_task_definition_keeps_grade_overrides_internal(): void {
  const json = taskDefinitionToJson({
    id: 1,
    abbreviation: "1",
    name: "Task",
    description: null,
    target_grade: null,
    start_date: null,
    target_date: null,
    due_date: null,
    is_graded: null,
    max_quality_pts: null,
    upload_requirements: [],
    grade_due_dates: {},
    grade_start_dates: { "2": CivilDate.parse("2026-07-01") },
  });
  assert.equal("grade_due_dates" in json, false);
}

export function test_unit_keeps_grade_definitions_internal(): void {
  const json = unitToJson({
    id: 1,
    code: "FIT0001",
    name: "Example Unit",
    my_role: null,
    start_date: null,
    end_date: null,
    active: true,
    description: null,
    grade_definitions: [{ id: "mastery", value: 1, name: "Mastery", abbreviation: "M" }],
    task_definitions: [],
  });
  assert.equal("grade_definitions" in json, false);
}

export function test_compact_unit_and_task_row_preserve_distinct_dates_definitions_and_role(): void {
  const compacted = compactTaskRow({
    id: 1,
    task_definition_id: 2,
    abbreviation: "1.1P",
    name: "Intro",
    status: "working_on_it",
    start_date: "2026-08-01",
    target_start_date: "2026-08-01",
    target_date: "2026-08-10",
    target_due_date: "2026-08-10",
    due_date: "2026-08-10",
    deadline: "2026-08-10",
    grade: null,
    grade_label: "-",
    extensions: 0,
    quality_pts: -1,
    is_overdue: false,
  });
  assert.equal(compacted.start_date, "2026-08-01");
  assert.equal(compacted.target_start_date, "2026-08-01");
  assert.equal(compacted.target_date, "2026-08-10");
  assert.equal(compacted.target_due_date, "2026-08-10");
  assert.equal(compacted.due_date, "2026-08-10");
  assert.equal(compacted.deadline, "2026-08-10");
  assert.equal("grade_label" in compacted, false);
  assert.equal("extensions" in compacted, false);
  assert.equal("quality_pts" in compacted, false);

  const unit = serializeMcpUnit({
    project: {
      id: 7,
      unit: { id: 9, code: "FIT1045", name: "Algorithms", my_role: "Student" },
      tasks: [
        { id: 1, task_definition_id: 2, due_date: "2026-08-08", times_assessed: 3 },
      ],
    },
    unit: {
      summary: { id: 9, code: "FIT1045", name: "Algorithms", my_role: null },
      description: "Core algorithms",
      task_definitions: [
        {
          id: 2,
          abbreviation: "1.1P",
          name: "Intro",
          description: "Write a loop",
          is_graded: true,
          max_quality_pts: 0,
          upload_requirements: [{ key: "file0", name: "Code", type: "code" }],
          target_date: "2026-08-05",
          due_date: "2026-08-05",
        },
        {
          id: 3,
          abbreviation: "2.1C",
          name: "Bonus",
          description: "Unassigned challenge",
          is_graded: false,
        },
      ],
    },
    tasks: [
      {
        id: 1,
        task_definition_id: 2,
        abbreviation: "1.1P",
        name: "Intro",
        status: "working_on_it",
        target_date: "2026-08-05",
        due_date: "2026-08-12",
        deadline: "2026-08-12",
      },
    ],
  }) as {
    unit: Record<string, unknown>;
    tasks: Array<Record<string, unknown>>;
    task_definitions?: Array<Record<string, unknown>>;
  };

  assert.equal(unit.unit.my_role, "Student");
  assert.equal(unit.tasks[0]?.description, "Write a loop");
  assert.equal(unit.tasks[0]?.is_graded, true);
  assert.equal(unit.tasks[0]?.max_quality_pts, 0, "max_quality_pts: 0 must be preserved");
  assert.deepEqual(unit.tasks[0]?.upload_requirements, [{ key: "file0", name: "Code", type: "code" }]);
  assert.equal(unit.tasks[0]?.times_assessed, 3);
  assert.equal(unit.tasks[0]?.task_due_date, "2026-08-08");
  assert.equal(unit.tasks[0]?.definition_due_date, "2026-08-05", "definition_due_date must be kept whenever it differs from effective due_date even if equal to target_date");
  assert.equal(unit.task_definitions?.length, 1);
  assert.equal(unit.task_definitions?.[0]?.id, 3);
  assert.equal(unit.task_definitions?.[0]?.description, "Unassigned challenge");
}
