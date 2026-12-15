import type {ConductorApiSession} from "../integrations/conductor-api.js";
import type {Provider} from "./engine.js";
import { ConductorApiError, type ConductorApiClient, type ConductorApiMessage } from "../integrations/conductor-api.js";
import { TerminalError } from "./telegram.js";

/** Files sent without a word of instruction still reach the agent with one. */
export const ATTACHMENTS_ONLY_PROMPT = "The owner sent the attached files without instructions. Open them, then respond to what they show.";

export function messageEnvelope(content: unknown): Record<string, any> | undefined {
  if (typeof content === "string") {
    try { content = JSON.parse(content); } catch { return undefined; }
  }
  return content && typeof content === "object" && !Array.isArray(content) ? content as Record<string, any> : undefined;
}

export function isSubmittedMessage(message: ConductorApiMessage, submittedId: string): boolean {
  return message.id === submittedId || (message.type === "userMessage" && messageEnvelope(message.content)?.id === submittedId);
}

/** The native turn may be named on either the input or the provider event. */
export function nativeTurnId(message: ConductorApiMessage): string | undefined {
  const envelope = messageEnvelope(message.content);
  const id = envelope?.turnId ?? envelope?.userMessageId ??
    (message.type === "userMessage" ? envelope?.id ?? message.id : undefined);
  return typeof id === "string" && id ? id : undefined;
}

export function nativeTurnFailure(raw: Record<string, any> | undefined): string | undefined {
  if (raw?.event?.type === "turn.failed") return String(raw.event.error?.message ?? "Provider turn failed").slice(0, 1000);
  if (raw?.type === "result" && (raw.is_error === true || /^error/.test(raw.subtype ?? ""))) {
    return (Array.isArray(raw.errors) ? raw.errors.map(String).join("; ") : String(raw.result ?? raw.subtype ?? "Provider turn failed")).slice(0, 1000);
  }
  return undefined;
}

/** Submission IDs identify commands; transcript rows have separate IDs. */
export async function findSubmittedMessage(api: ConductorApiClient, sessionId: string, submittedId: string): Promise<ConductorApiMessage | null> {
  try {
    const message = await api.getMessage(submittedId);
    if (message.sessionId !== sessionId) throw new Error("Message identity mismatch: different session");
    return message;
  } catch (error) {
    if (!(error instanceof ConductorApiError) || error.status !== 404) throw error;
  }
  for (let offset = 0; offset < 10_000; offset += 100) {
    const page = await api.listSessionMessages({sessionId, offset, limit: 100});
    const message = page.find(m => isSubmittedMessage(m, submittedId));
    if (message) {
      if (message.sessionId !== sessionId) throw new Error("Message identity mismatch: different session");
      return message;
    }
    if (page.length < 100) return null;
  }
  throw new Error("Message reconciliation exceeded its transcript limit; refusing an uncertain replay");
}

/** Preserve native session settings; unknown models never authorize a guessed provider. */
export function nativeSessionProvider(session: ConductorApiSession): Provider {
  const model = session.model ?? session.resolvedModel ?? "";
  const resolved = (session.resolvedModel ?? model).toLowerCase();
  const agent = /^(gpt|o\d|codex)([-_.]|$)/.test(resolved) ? "codex"
    : /(^|[-_.])(claude|opus|sonnet|haiku|fable)([-_.]|$)/.test(resolved) ? "claude"
    : /^(grok|composer|deepseek)[-_.]/.test(resolved) ? "cursor" : undefined;
  if (!agent || !model) throw new TerminalError("Native session model is unavailable or unsupported; select a supported session with /threads.");
  return {agent, model, effort: session.effort ?? "high"};
}
