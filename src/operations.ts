import { defineCatalog, type Catalog, type Operation } from "@bunizao/cli-kit/operations";
import * as z from "zod";

import type { OnTrackService, TaskSheet } from "./application-core.js";
import { writableTaskStates } from "./status.js";

// OnTrack's Operation catalog, published from `ontrack/core` (unicorn ADR-0054). Each handler
// runs on an OnTrackService, which holds a signed-in OnTrackClient and runs in Node, Bun and
// Workers. Downloads and submissions write or read local files, so they stay in the CLI's
// OnTrackApplication for now.

const unit = z.string().min(1).describe("A unit code or name as `units` shows it (e.g. FIT2004), or a project ID.");
const task = z.string().min(1).describe("A task abbreviation as `tasks` shows it (e.g. 1.1P), or a task definition ID.");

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
