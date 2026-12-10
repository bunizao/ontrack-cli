import { defineCatalog, type Catalog, type Operation } from "@bunizao/cli-kit/operations";
import * as z from "zod";

import type { OnTrackService, ResourceFile, TaskSheet } from "./application-core.js";
import { writableTaskStates } from "./status.js";
import { submissionTypes } from "./submission.js";

// OnTrack's Operation catalog, published from `ontrack/core` (unicorn ADR-0054). Each handler
// runs on an OnTrackService, which holds a signed-in OnTrackClient and runs in Node, Bun and
// Workers. Downloads come back as bytes for the host to save; `submit` reads local files, so it
// only exists on a host whose service was given an upload reader (`ontrack/sign-in`).

const unit = z.string().min(1).describe("Unit ID, code, or name");
const task = z.string().min(1).describe("Task abbreviation or ID");

/** A project ID as typed, or the one project whose unit code or name matches. */
export async function projectId(
  service: OnTrackService,
  reference: string,
  options?: { readonly live?: boolean },
): Promise<number> {
  const trimmed = reference.trim();
  return /^\d+$/u.test(trimmed) ? Number(trimmed) : service.resolveProject(trimmed, options);
}

type Kind = "read" | "repeatable" | "write";

function operation<S extends z.ZodObject>(
  fields: Omit<Operation<OnTrackService>, "input" | "run" | "mutates" | "destructive" | "idempotent"> & {
    readonly kind: Kind;
    readonly input: S;
    readonly run: (service: OnTrackService, input: z.output<S>) => Promise<unknown>;
  },
): Operation<OnTrackService> {
  const { kind, run, ...rest } = fields;
  return {
    ...rest,
    mutates: kind !== "read",
    // Reading comments again or setting the same status changes nothing more; a sent comment stays.
    destructive: kind === "write",
    idempotent: kind !== "write",
    run: run as Operation<OnTrackService>["run"],
  };
}

export const ONTRACK_OPERATIONS: readonly Operation<OnTrackService>[] = [
  operation({
    name: "whoami",
    title: "Signed-in user",
    when: "who am I signed in as",
    what: "The signed-in OnTrack user.",
    command: "ontrack user",
    kind: "read",
    input: z.object({}),
    run: (service) => service.user(),
  }),
  operation({
    name: "units",
    title: "Units",
    when: "my OnTrack units",
    what: "Your OnTrack units (projects), with the project ID each tool also accepts.",
    command: "ontrack units list [--include-inactive]",
    kind: "read",
    input: z.object({ include_inactive: z.boolean().default(false).describe("Include units from past teaching periods.") }),
    run: (service, input) => service.projects({ includeInactive: input.include_inactive }),
  }),
  operation({
    name: "unit",
    title: "Unit",
    when: "a unit's tasks and progress",
    what: "One unit: its tasks with status, due dates and target grades.",
    command: "ontrack units show UNIT",
    args: ["unit"],
    kind: "read",
    input: z.object({ unit }),
    run: async (service, input) => service.project(await projectId(service, input.unit)),
  }),
  operation({
    name: "tasks",
    title: "Tasks",
    when: "which tasks are left / what needs fixing",
    what: "The tasks in a unit, optionally only those with the given statuses.",
    command: "ontrack tasks list UNIT",
    args: ["unit"],
    kind: "read",
    input: z.object({
      unit,
      statuses: z.array(z.string()).default([]).describe("OnTrack statuses to keep, e.g. not_started, working_on_it, fix_and_resubmit."),
    }),
    run: async (service, input) => service.tasks(await projectId(service, input.unit), { statuses: input.statuses }),
  }),
  operation({
    name: "task",
    title: "Task",
    when: "one task's status and requirements",
    what: "One task: status, dates, description and upload requirements.",
    command: "ontrack tasks show UNIT TASK",
    args: ["unit", "task"],
    kind: "read",
    input: z.object({ unit, task }),
    run: async (service, input) => service.taskShow(await projectId(service, input.unit), input.task),
  }),
  operation({
    name: "task_sheet",
    title: "Task sheet",
    when: "what a task asks for / the task brief",
    what: "One task's task sheet: the PDF brief, as bytes with its file name.",
    command: "ontrack tasks read UNIT TASK",
    args: ["unit", "task"],
    kind: "read",
    input: z.object({ unit, task }),
    // The PDF itself: a host turns it into Markdown (the CLI with pdf.js, the Worker with Workers AI).
    run: async (service, input): Promise<TaskSheet> => service.taskSheet(await projectId(service, input.unit), input.task),
  }),
  operation({
    name: "task_files",
    title: "Task resources",
    when: "the starter files or resources for a task",
    what: "The files staff attached to one task, as bytes with their file name (usually a zip).",
    command: "ontrack tasks get UNIT TASK --resources",
    args: ["unit", "task"],
    kind: "read",
    input: z.object({ unit, task }),
    run: async (service, input): Promise<ResourceFile> => service.taskResources(await projectId(service, input.unit), input.task),
  }),
  operation({
    name: "unit_files",
    title: "Unit resources",
    when: "download everything for a unit",
    what: "Every task sheet and resource of one unit as a zip archive, as bytes with its file name.",
    command: "ontrack units get UNIT",
    args: ["unit"],
    kind: "read",
    input: z.object({ unit }),
    run: async (service, input): Promise<ResourceFile> => service.unitResources(await projectId(service, input.unit)),
  }),
  operation({
    name: "submit",
    title: "Submit a task",
    when: "hand in a task (only when asked)",
    what: "Upload one local file per upload requirement, in the task's order, and submit the task. With dry_run it checks the files and returns the plan without sending anything.",
    command: "ontrack tasks submit UNIT TASK --file report.pdf",
    args: ["unit", "task", "files"],
    kind: "write",
    needsLocalFilesystem: true,
    input: z.object({
      unit,
      task,
      files: z.array(z.string().min(1)).min(1).describe("Local file paths, one per upload requirement, in the task's order."),
      type: z.enum(submissionTypes).default("ready_for_feedback").describe("What the submission asks for."),
      comment: z.string().trim().min(1).optional().describe("A comment for the tutor, sent with the submission."),
      accept_tii_eula: z.boolean().default(false).describe("Accept the Turnitin licence when the task requires it."),
      dry_run: z.boolean().default(false).describe("Check the files and return the plan; send nothing."),
    }),
    run: async (service, input) => {
      const plan = await service.prepareTaskSubmission(await projectId(service, input.unit, { live: true }), input.task, {
        files: input.files,
        type: input.type,
        acceptTiiEula: input.accept_tii_eula,
        ...(input.comment === undefined ? {} : { comment: input.comment }),
      });
      if (!input.dry_run) return service.submitTask(plan);
      return {
        action: "planned",
        project_id: plan.projectId,
        task_definition_id: plan.taskDefinitionId,
        task: plan.task,
        previous_status: plan.previousStatus,
        submission_type: plan.type,
        ...(plan.comment === undefined ? {} : { comment: plan.comment }),
        uploads: plan.uploads.map((upload) => ({ requirement: upload.requirementName, type: upload.requirementType, name: upload.filename, bytes: upload.bytes.length })),
      };
    },
  }),
  operation({
    name: "chats",
    title: "Task chats",
    when: "any new comments from my tutor",
    what: "Unread comment counts per task in a unit.",
    command: "ontrack chats list UNIT",
    args: ["unit"],
    kind: "read",
    input: z.object({ unit }),
    run: async (service, input) => service.chats(await projectId(service, input.unit), {}),
  }),
  // OnTrack marks a task's comments read when their history is fetched.
  operation({
    name: "chat",
    title: "Task chat",
    when: "what my tutor said on a task",
    what: "One task's comment history. Fetching it marks those comments read in OnTrack.",
    command: "ontrack chats read UNIT TASK --yes",
    args: ["unit", "task"],
    kind: "repeatable",
    input: z.object({ unit, task }),
    run: async (service, input) => service.chats(await projectId(service, input.unit, { live: true }), { task: input.task }),
  }),
  operation({
    name: "send_chat",
    title: "Send a task comment",
    when: "reply to my tutor on a task (only when asked)",
    what: "Post a comment on one task; the teaching staff see it and it cannot be removed from here.",
    command: 'ontrack chats send UNIT TASK --message "..."',
    args: ["unit", "task"],
    kind: "write",
    input: z.object({ unit, task, message: z.string().trim().min(1).describe("The comment text.") }),
    run: async (service, input) => service.chatSend(await service.prepareChatSend(await projectId(service, input.unit, { live: true }), input.task, input.message)),
  }),
  operation({
    name: "set_task_status",
    title: "Set task status",
    when: "mark a task as working on it or need help (only when asked)",
    what: "Set one task's status to not_started, working_on_it or need_help.",
    command: "ontrack tasks set UNIT TASK STATE",
    args: ["unit", "task", "state"],
    kind: "repeatable",
    input: z.object({ unit, task, state: z.enum(writableTaskStates).describe("The new status.") }),
    run: async (service, input) => service.taskState(await projectId(service, input.unit, { live: true }), input.task, input.state),
  }),
  operation({
    name: "roles",
    title: "Teaching roles",
    when: "units I teach",
    what: "Teaching roles you hold, with their units.",
    command: "ontrack roles list [--all]",
    kind: "read",
    input: z.object({ all: z.boolean().default(false).describe("Include inactive roles.") }),
    run: (service, input) => service.roles({ showAll: input.all }),
  }),
];

export const ontrackCatalog: Catalog<OnTrackService> = defineCatalog("ontrack", ONTRACK_OPERATIONS);
