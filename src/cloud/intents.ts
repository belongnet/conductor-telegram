import type { Provider } from "./engine.js";

/**
 * Requests in the owner's own words that are about their work rather than for an agent: "what's waiting for me?",
 * "stop this agent, not the others". They are recognized here, locally and at once, from whole short sentences only;
 * anything longer, or merely containing such words, is ordinary work and goes to the agent as typed. Conductor's
 * router handles the ambiguous rest, and `/send` is never inspected at all.
 *
 * Recognizing a request never acts on it: views open at once, and anything that changes work asks first.
 */
export type Intent =
  | { kind: "inbox" }
  | { kind: "home"; filter?: "r" | "a" | "d" }
  | { kind: "activity"; hours: number }
  | { kind: "workspaces"; filter?: "archived" | "conductor" }
  | { kind: "models" }
  | { kind: "new"; agent?: Provider["agent"] }
  | { kind: "status" }
  | { kind: "preview" }
  | { kind: "latest" }
  | { kind: "threads" }
  /** A section move. `explicit` when the words said "section"; otherwise the section must already exist. */
  | { kind: "move"; section: string; explicit: boolean }
  /** The current turn of the targeted thread, and nothing else. */
  | { kind: "cancel" }
  | { kind: "stop" }
  | { kind: "sleep" }
  | { kind: "archive" };

/** Longer than this, a message is a task, whatever words it contains. */
const MAX_INTENT_LENGTH = 80;

const AGENT = "(claude|codex|cursor)";
const HERE = "(?: (?:here|in here|in this workspace|on this|for this|in this topic))?";
const ME = "(?: me)?";

/** "overnight", "today", "the last 6 hours": a window in hours, at most a week. */
function hoursFrom(phrase: string | undefined): number {
  const words = (phrase ?? "").trim();
  if (!words || /overnight|last night|while i was (?:away|out|asleep)/.test(words)) return 12;
  if (/^today$/.test(words)) return 24;
  if (/^yesterday$/.test(words)) return 48;
  if (/week/.test(words)) return 168;
  const match = words.match(/(\d{1,3}) ?(hours?|h|days?|d)\b/);
  if (!match) return 12;
  const hours = Number(match[1]) * (match[2].startsWith("d") ? 24 : 1);
  return Math.min(Math.max(hours, 1), 168);
}

const WINDOW = "(overnight|last night|today|yesterday|this week|while i was (?:away|out|asleep)|(?:in |over )?the (?:last|past) \\d{1,3} ?(?:hours?|h|days?|d))";

const RULES: Array<[RegExp, (match: RegExpMatchArray) => Intent]> = [
  // What needs the owner.
  [/^(?:what(?:'s| is)|is (?:there )?anything|anything) (?:waiting|pending)(?: (?:for|on) me)?$/, () => ({ kind: "inbox" })],
  [/^what (?:needs|requires) (?:me|my (?:attention|input|answer|answers|decision|decisions))$/, () => ({ kind: "inbox" })],
  [/^(?:show|open|check)(?: me)? (?:my |the )?(?:inbox|pending questions|open questions|decisions)$/, () => ({ kind: "inbox" })],
  [/^(?:do you|does anyone|does anything|does any agent) need (?:anything|something) from me$/, () => ({ kind: "inbox" })],
  [/^(?:any|are there any) (?:questions|decisions) (?:for me|waiting(?: for me)?)$/, () => ({ kind: "inbox" })],
  // What runs, and the dashboard itself.
  [/^(?:show|list|see)(?: me)? (?:everything|all(?: the)?(?: (?:agents|workspaces|tasks|work))?|what(?:'s| is)) (?:that(?:'s| is) |is |currently |still )?running(?: (?:right )?now)?$/, () => ({ kind: "home", filter: "r" })],
  [/^what(?:'s| is| are)(?: the)?(?: agents)? (?:currently |still )?running(?: (?:right )?now)?$/, () => ({ kind: "home", filter: "r" })],
  [/^what are (?:the |my )?agents (?:doing|working on)(?: (?:right )?now)?$/, () => ({ kind: "home", filter: "r" })],
  [/^(?:show|list)(?: me)? (?:everything|all(?: the)? (?:work|tasks|workspaces)) (?:that(?:'s| is) )?(?:done|finished|completed)(?: today)?$/, () => ({ kind: "home", filter: "d" })],
  [/^what (?:finished|got done|was finished|was completed) today$/, () => ({ kind: "home", filter: "d" })],
  [/^(?:show|open)(?: me)?(?: the| my)? (?:dashboard|mission control|home|overview)$/, () => ({ kind: "home" })],
  [/^(?:what(?:'s| is) )?the status of everything$/, () => ({ kind: "home" })],
  // What happened.
  [new RegExp(`^what(?: has|'s)? happened ${WINDOW}$`), (m) => ({ kind: "activity", hours: hoursFrom(m[1]) })],
  [new RegExp(`^what did i miss(?: ${WINDOW})?$`), (m) => ({ kind: "activity", hours: hoursFrom(m[1]) })],
  [/^catch me up$/, () => ({ kind: "activity", hours: 12 })],
  [/^(?:show|open)(?: me)?(?: the| my)? (?:recent )?activity(?: log)?$/, () => ({ kind: "activity", hours: 12 })],
  // Finding work.
  [/^(?:show|list)(?: me)? (?:my |all |the |all my )?(archived )?workspaces$/, (m) => ({ kind: "workspaces", filter: m[1] ? "archived" : undefined })],
  [/^(?:show|list)(?: me)? (?:the |available |my )?models$/, () => ({ kind: "models" })],
  [/^(?:which|what) models (?:can i use|are available|do i have)$/, () => ({ kind: "models" })],
  // Starting work: the guided picker, never a task by itself.
  [new RegExp(`^(?:start|spin up|launch|create|add|open|fire up|kick off) (?:a |an |another |one more )?(?:new )?(?:${AGENT} )?(?:agent|thread)${HERE}$`), (m) => ({ kind: "new", agent: m[1] as Provider["agent"] | undefined })],
  [new RegExp(`^(?:a )?(?:new|another) (?:${AGENT} )?(?:agent|thread)${HERE}$`), (m) => ({ kind: "new", agent: m[1] as Provider["agent"] | undefined })],
  [/^(?:start|create|launch) (?:a )?new (?:task|workspace)$/, () => ({ kind: "new" })],
  // About this workspace.
  [/^(?:show|open|send|give|get|share)(?: me)? (?:the |a )?preview(?: (?:link|url))?$/, () => ({ kind: "preview" })],
  [/^(?:where(?:'s| is)|what(?:'s| is)) the preview(?: (?:link|url))?$/, () => ({ kind: "preview" })],
  [/^(?:can i|let me) see the preview$/, () => ({ kind: "preview" })],
  [new RegExp(`^(?:show|send|give|get)${ME} (?:the |your )?(?:latest|last) (?:reply|answer|response)$`), () => ({ kind: "latest" })],
  [new RegExp(`^(?:show|list)${ME} (?:the |all )?threads${HERE}$`), () => ({ kind: "threads" })],
  [new RegExp(`^(?:show|open)${ME} (?:the )?(?:controls|control card|workspace card)$`), () => ({ kind: "status" })],
  [/^move (?:this|it|this workspace|the workspace)(?: workspace)? (?:in)?to (?:the )?(.{1,40}?)( section)?$/, (m) => ({ kind: "move", section: m[1].trim(), explicit: !!m[2] })],
  [/^put (?:this|it|this workspace)(?: workspace)? in(?:to)? (?:the )?(.{1,40}?) section$/, (m) => ({ kind: "move", section: m[1].trim(), explicit: true })],
  // Stopping: one thread's turn, or everything.
  [/^(?:stop|cancel|kill|halt|abort|interrupt) (?:just |only )?(?:this|that|the current) (?:agent|thread|turn|run|one)(?:,? (?:but |and )?(?:not|leave|keep) (?:the )?others?(?: (?:running|alone|going))?)?(?: only)?$/, () => ({ kind: "cancel" })],
  [/^(?:stop|cancel) (?:only|just) (?:this|that)(?: one| agent| thread)?$/, () => ({ kind: "cancel" })],
  [/^(?:stop|cancel) this(?: one)?,? (?:but )?not the others$/, () => ({ kind: "cancel" })],
  [/^(?:stop|halt|kill) (?:everything|all(?: the)? agents|all threads|every agent|all of them|it all)(?: (?:here|in this workspace|now))?$/, () => ({ kind: "stop" })],
  [/^(?:put (?:this|it|this workspace) to sleep|sleep this(?: workspace)?)$/, () => ({ kind: "sleep" })],
  [/^archive (?:this|it)(?: workspace)?$/, () => ({ kind: "archive" })],
];

/** The words that matter: case, curly quotes, greetings, a bot mention, and trailing courtesy and punctuation removed. */
export function normalizeRequest(text: string): string {
  let words = text.normalize("NFKC").toLowerCase().replace(/[‘’ʼ`´]/g, "'").replace(/\s+/g, " ").trim();
  words = words.replace(/^@\w+[,:]?\s*/, "");
  for (let i = 0; i < 3; i++) {
    words = words.replace(/^(?:hey|hi|hello|ok|okay|so|um|uh|right|alright|please|pls|plz|and|but|conductor)[,!.]?\s+/, "");
    words = words.replace(/^(?:can|could|would|will) you\s+(?:please\s+)?/, "");
  }
  for (let i = 0; i < 2; i++) {
    // Emoji and symbols first, then courtesy and punctuation, so "what's waiting? 🙏" and "the preview please!" both end clean.
    words = words.replace(/[^\p{L}\p{N}'"?!.,:;()\- ]+$/u, "").trim();
    words = words.replace(/(?:[\s,]+(?:please|pls|thanks|thank you))?[\s.!?…:;)\]]*$/u, "").trim();
  }
  return words;
}

/** A request about the owner's work, if the whole message is one. */
export function detectIntent(text: string): Intent | undefined {
  if (!text || /\n\s*\S/.test(text.trim())) return undefined;
  const words = normalizeRequest(text);
  if (!words || words.length > MAX_INTENT_LENGTH) return undefined;
  for (const [pattern, intent] of RULES) {
    const match = words.match(pattern);
    if (!match) continue;
    const found = intent(match);
    // A section keeps the capitals the owner wrote, since a new one is created under exactly that name.
    if (found.kind === "move") found.section = originalCase(text, found.section);
    return found;
  }
  return undefined;
}

function originalCase(text: string, lowered: string): string {
  const pattern = lowered.split(" ").map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  const matches = [...text.normalize("NFKC").matchAll(new RegExp(pattern, "giu"))];
  return (matches.at(-1)?.[0] ?? lowered).replace(/\s+/g, " ").trim();
}

/** The read-only and workspace requests Conductor's router may name for a message it judges to be about the owner's work. */
export const ROUTER_REQUESTS = ["inbox", "running", "done", "dashboard", "activity", "workspaces", "models", "new",
  "status", "preview", "latest", "threads", "cancel", "stop", "sleep", "archive"] as const;
export type RouterRequest = typeof ROUTER_REQUESTS[number];
/** Requests about one workspace: the router must name which. */
export const WORKSPACE_REQUESTS: ReadonlySet<RouterRequest> = new Set(["status", "preview", "latest", "threads", "cancel", "stop", "sleep", "archive"]);

export function routerIntent(request: RouterRequest, hours?: number): Intent {
  switch (request) {
    case "running": return { kind: "home", filter: "r" };
    case "done": return { kind: "home", filter: "d" };
    case "dashboard": return { kind: "home" };
    case "activity": return { kind: "activity", hours: Math.min(Math.max(Math.round(hours ?? 12), 1), 168) };
    case "inbox": return { kind: "inbox" };
    case "workspaces": return { kind: "workspaces" };
    case "models": return { kind: "models" };
    case "new": return { kind: "new" };
    case "status": return { kind: "status" };
    case "preview": return { kind: "preview" };
    case "latest": return { kind: "latest" };
    case "threads": return { kind: "threads" };
    case "cancel": return { kind: "cancel" };
    case "stop": return { kind: "stop" };
    case "sleep": return { kind: "sleep" };
    case "archive": return { kind: "archive" };
  }
}
