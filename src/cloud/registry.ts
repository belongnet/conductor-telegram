/**
 * Every command the cloud gateway answers, in one list. Telegram's command menu and /help are both generated from it,
 * so neither can drift from what the gateway actually does.
 */
export interface CommandSpec {
  command: string;
  /** What the menu shows: short, imperative, under Telegram's 256 characters. */
  description: string;
  /** How /help writes it, when it takes arguments. */
  usage?: string;
  group: "Mission Control" | "Work" | "Workspace controls" | "Setup and health";
  /** Shown in Telegram's command menu. Aliases and rarely typed commands stay out of it. */
  menu?: boolean;
  aliases?: string[];
}

export const COMMANDS: CommandSpec[] = [
  { command: "home", description: "Mission Control: everything running and waiting", group: "Mission Control", menu: true, aliases: ["dashboard"] },
  { command: "new", description: "Start a task: pick a project and model, then send it", usage: "/new [project]", group: "Mission Control", menu: true },
  { command: "inbox", description: "Questions, failures and blocked work waiting for you", group: "Mission Control", menu: true },
  { command: "workspaces", description: "Find, link and restore workspaces", usage: "/workspaces [archived|conductor|search]", group: "Mission Control", menu: true },
  { command: "activity", description: "What happened recently", usage: "/activity [hours]", group: "Mission Control", menu: true },
  { command: "models", description: "Models you can launch, live from Conductor", group: "Mission Control", menu: true },

  { command: "run", description: "Start a task directly", usage: "/run <project> <task>", group: "Work", menu: true, aliases: ["cloud"] },
  { command: "send", description: "Follow up in a workspace, never treated as a request to manage it", usage: "/send [workspace] <message>", group: "Work", menu: true },
  { command: "threads", description: "Choose, start or reopen agent threads", usage: "/threads [new <prompt>|archived]", group: "Work", menu: true },
  { command: "review", description: "Native review in a separate thread", usage: "/review [PR number or URL]", group: "Work", menu: true },
  { command: "decisions", description: "Unanswered questions", group: "Work" },
  { command: "answer", description: "Answer a question by its number", usage: "/answer <id> <answer>", group: "Work" },
  { command: "skills", description: "List skill shortcuts; /skill <name> [instructions] runs one in a workspace", group: "Work" },

  { command: "status", description: "A workspace's control card in its topic; the list of workspaces elsewhere", group: "Workspace controls", menu: true },
  { command: "cancel", description: "Cancel the current turn only; other agents keep running", group: "Workspace controls", menu: true },
  { command: "stop", description: "Stop every agent in a workspace", group: "Workspace controls", menu: true },
  { command: "resume", description: "Explicitly continue stopped or sleeping work", usage: "/resume [instructions]", group: "Workspace controls", menu: true },
  { command: "sleep", description: "Put a workspace to sleep; the next message wakes it", group: "Workspace controls", menu: true },
  { command: "archive", description: "Archive a workspace and close its topic", group: "Workspace controls", menu: true },
  { command: "restore", description: "Bring an archived workspace back", usage: "/restore [workspace]", group: "Workspace controls", menu: true },
  { command: "preview", description: "Show, share, change or remove the preview", usage: "/preview [port|off]", group: "Workspace controls", menu: true },
  { command: "sections", description: "Move a workspace between Conductor sections", usage: "/sections [new <name>]", group: "Workspace controls", menu: true },
  { command: "files", description: "Files exchanged with a workspace", group: "Workspace controls", menu: true },
  { command: "rename", description: "Rename a workspace", usage: "/rename <name>", group: "Workspace controls" },
  { command: "renamethread", description: "Rename the selected thread", usage: "/renamethread <name>", group: "Workspace controls" },

  { command: "projects", description: "List Conductor repositories", group: "Setup and health", menu: true, aliases: ["repos"] },
  { command: "link", description: "Show or change which project a repo topic routes to", usage: "/link [project]", group: "Setup and health" },
  { command: "sync", description: "Refresh cloud workspace topics", group: "Setup and health" },
  { command: "prs", description: "Pull request status", group: "Setup and health" },
  { command: "fleet", description: "Cloud activity across the organization", usage: "/fleet [hours]", group: "Setup and health" },
  { command: "lanes", description: "Durable lane status and audited controls", usage: "/lanes [control]", group: "Setup and health" },
  { command: "ping", description: "Gateway health", group: "Setup and health", menu: true },
  { command: "setup", description: "Setup help; /setup topics turns on workspace topics in this private chat", usage: "/setup [topics]", group: "Setup and health" },
  { command: "help", description: "Every command", group: "Setup and health", menu: true },
];

const COMMAND_NAME = /^[a-z0-9_]{1,32}$/;

/** Telegram's command menu: at most 100 entries, each a valid command name with a description. */
export function menuCommands(): Array<{ command: string; description: string }> {
  return COMMANDS.filter((spec) => spec.menu && COMMAND_NAME.test(spec.command))
    .map((spec) => ({ command: spec.command, description: spec.description.slice(0, 256) }))
    .slice(0, 100);
}

/** /help, grouped the way the menu is. */
export function helpText(): string {
  const groups = new Map<CommandSpec["group"], string[]>();
  for (const spec of COMMANDS) {
    const name = spec.usage ?? `/${spec.command}`;
    const aliases = spec.aliases?.length ? ` (or ${spec.aliases.map((alias) => `/${alias}`).join(", ")})` : "";
    groups.set(spec.group, [...(groups.get(spec.group) ?? []), `${name}${aliases} — ${spec.description}`]);
  }
  const sections = [...groups.entries()].map(([group, lines]) => `${group}\n${lines.join("\n")}`);
  return `${sections.join("\n\n")}\n\nReply to a forwarded message or use its workspace topic to target it. Photos, videos, files, and voice notes are supported. Plain requests such as “what's waiting for me?” work too.`;
}
