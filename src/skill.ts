import { agentFiles, type Intent, type ProgramDescription } from "@bunizao/cli-kit";

// What a person says, mapped to the one command that answers it.
// UNIT and TASK are placeholders; the site's own lists are the vocabulary.
export const INTENTS: readonly Intent[] = [
  {
    when: "which units am I in / how are units named here",
    what: "Your enrolled units with project ID, code, name and target grade.",
    command: "ontrack courses",
    then: "`--include-inactive` for past units",
  },
  {
    when: "what's in UNIT / my target grade / overall progress",
    what: "One unit with your target grade and overall progress.",
    command: "ontrack courses show UNIT",
  },
  {
    when: "which tasks / what's due / what needs work",
    what: "Every task in the unit with its status and due date.",
    command: "ontrack tasks UNIT",
    then: "`--status <status...>` to narrow",
  },
  {
    when: "what does task X say / the task sheet",
    what: "The task sheet as Markdown.",
    command: "ontrack tasks read UNIT TASK",
    then: "`--outline`, `--section`, or `--pages` for large sheets; `tasks show` for status only",
  },
  {
    when: "download the task sheet / task resources",
    what: "The task sheet, or with `--resources` its linked files, saved to disk.",
    command: "ontrack tasks get UNIT TASK [--resources] --dest PATH",
    then: "`ontrack courses get UNIT` for the whole unit",
  },
  {
    when: "any tutor feedback / unread messages",
    what: "Unread chat comments per task.",
    command: "ontrack chats UNIT",
  },
  {
    when: "read the tutor's comments on a task",
    what: "The task's chat history. It also marks the comments read upstream.",
    command: "ontrack chats read UNIT TASK --yes",
    then: "tell the user before running it",
  },
  {
    when: "mark a task ready / working on it / need help",
    what: "Sets the task's workflow state.",
    command: "ontrack tasks set UNIT TASK STATE",
  },
  {
    when: "submit files for a task",
    what: "Uploads the files as the task's submission.",
    command: "ontrack tasks submit UNIT TASK --file F",
  },
  {
    when: "message the tutor on a task",
    what: "Sends one chat message on the task.",
    command: "ontrack chats send UNIT TASK --message \"...\"",
  },
  {
    when: "am I signed in / is it working",
    what: "Whether the saved session still works.",
    command: "ontrack auth status",
    then: "`ontrack auth login` to sign in; `ontrack doctor --live --cookies` when access still fails",
  },
  {
    when: "my teaching roles",
    what: "The teaching roles you hold.",
    command: "ontrack roles",
    then: "`--all` includes inactive roles",
  },
  {
    when: "use OnTrack from Claude on the web, ChatGPT or a phone",
    what: "Deploys a private remote MCP server and prints its URL and a pairing code.",
    command: "ontrack mcp deploy",
    then: "follow [references/setup.md](references/setup.md)",
  },
  {
    when: "connect another AI app / the pairing code expired",
    what: "A new one-time pairing code for the deployed server.",
    command: "ontrack mcp pair",
  },
  {
    when: "is the remote MCP still signed in",
    what: "The deployed server's OnTrack session and when it renews.",
    command: "ontrack mcp status",
  },
];

// One-time install, auth modes, renewal details, and remote MCP deployment live in references/setup.md
// so SKILL.md stays concise on every normal turn.
const SETUP_REFERENCE = [
  "# OnTrack CLI Setup & Remote MCP",
  "",
  "## Install and Sign In",
  "",
  "```bash",
  "npm install -g ontrack",
  'export ONTRACK_BASE_URL="https://ontrack.example.edu"  # your institution\'s OnTrack site',
  "ontrack auth login",
  "```",
  "",
  "## Authentication & Session Renewal",
  "",
  "- Sign in with `ontrack auth login`: `--browser` opens a private CLI browser, `--reuse-browser` reuses the everyday browser's cookies, `--paste` reads credentials from stdin.",
  "- `auth status --local` reads the cache without a network call, `auth renew` renews once, and `auth logout` ends the session and clears the session and read caches.",
  "- Credentials set in the environment or config override the cache.",
  "- `auth status --local` and `doctor` report `renewal_expires_at`. Under 24 hours left, ask the user to sign in on the OnTrack website or run `auth login`, because renewal stops working once it lapses. `doctor` exits 3 when a check fails.",
  "",
  "## Set Up Remote MCP",
  "",
  "Copy this checklist into your reply and tick each step as it is done. The person does three steps in a browser; the agent runs the rest and waits at each.",
  "",
  "```text",
  "- [ ] `ontrack auth status` works, so the site is configured",
  "- [ ] `okta-auth --help` runs; otherwise `npm install -g okta-auth-cli`",
  "- [ ] Run `okta-auth setup`. PERSON: saves their Okta username, password and authenticator secret on the page it opens",
  "- [ ] Run `npx wrangler whoami`; if signed out, run `npx wrangler login`. PERSON: approves Cloudflare in the browser",
  "- [ ] Run `ontrack mcp deploy` and give the person the `url` and `pairing_code` it prints",
  "- [ ] PERSON: adds the URL as a custom connector in their AI app and types the code on the approval page",
  "- [ ] Run `ontrack mcp status` and confirm `session.username` is theirs",
  "```",
  "",
  "- Remote MCP security: never ask for the Okta password or authenticator secret in chat, and never run `okta-auth export`.",
  "- A pairing code lasts ten minutes and approves one client. Running `mcp deploy` again updates the server in place.",
  "",
].join("\n");

const DESCRIPTION =
  "Reads OnTrack and Doubtfire units, tasks, task sheets and tutor chats from the terminal; sets task status, submits files and messages tutors when asked";

// Moodle and Ed Discussion skills sit next to this one, so name the overlap and send it there.
const USE_WHEN =
  'the user names OnTrack or Doubtfire, or asks about portfolio tasks, task sheets, task status, a target grade or tutor feedback on a task: "which tasks are overdue", "what does 3.1P ask for", "did my tutor reply", "mark 2.1P ready for feedback", "submit my pass task". Moodle assignments, quizzes and the gradebook belong to moodle-cli; Ed forum threads and lessons belong to edstem-cli';

/** Every generated agent file, keyed by path from the repository root. */
export function skillFiles(program: ProgramDescription, version: string): Record<string, string> {
  return agentFiles({
    skill: {
      name: "ontrack-cli",
      description: DESCRIPTION,
      useWhen: USE_WHEN,
      title: "OnTrack CLI",
      intro: [
        "Use `ontrack` to inspect and update OnTrack from a terminal. Start from what the user said, not from ids.",
        "`UNIT` is a project ID, unit code, or name shown by `ontrack courses`; `TASK` is the abbreviation shown by `ontrack tasks UNIT` or a task definition ID. Never guess ambiguous references — pick a project ID from the list the CLI prints.",
      ].join("\n\n"),
      intents: INTENTS,
      rules: [
        "`courses`, `units` and `projects` are interchangeable; pass `--compact` for compact JSON without null/false defaults.",
        "`chats read` is the exception to the `read` rule: it marks the comments read upstream, so `ontrack chats` stops flagging them; it needs `--yes`.",
        "First-time setup, auth login modes, session renewal (`renewal_expires_at`), and remote MCP deployment live in [references/setup.md](references/setup.md).",
      ],
      program,
    },
    references: {
      "setup.md": SETUP_REFERENCE,
    },
    version,
    repository: "https://github.com/bunizao/ontrack-cli",
    author: { name: "bunizao", url: "https://github.com/bunizao" },
    license: "MIT",
    keywords: ["ontrack", "doubtfire", "university", "tasks", "cli"],
    openai: {
      displayName: "OnTrack CLI",
      shortDescription: "Check OnTrack tasks, read task sheets, follow tutor chats and submit work",
      defaultPrompt: "Use $ontrack-cli to check my OnTrack tasks, read a task sheet or tutor feedback, or submit a task with the narrowest relevant command.",
    },
  });
}
