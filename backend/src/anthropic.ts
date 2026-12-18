import Anthropic from "@anthropic-ai/sdk";
import { cleanDraft } from "./clean.js";

/**
 * Lazily construct the client so importing this module without ANTHROPIC_API_KEY
 * (e.g. when LLM_PROVIDER=ollama for dev/test) does not throw. The SDK constructor
 * throws when the key is missing, so we only build it when Anthropic is actually used.
 */
let client: Anthropic | null = null;
function getClient(): Anthropic {
  // Fail inside the desktop client's 45s window (reply.rs): 20s per attempt,
  // one retry. The SDK default (10 min, 2 retries) would leave the client
  // timing out with no idea why.
  return (client ??= new Anthropic({ timeout: 20_000, maxRetries: 1 }));
}

/**
 * Model tiering is a deliberate product decision (see docs/ROADMAP.md pricing):
 * Personal gets a cheap, fast model; Professional gets the strongest model.
 * This is the paid-tier lever, not an arbitrary downgrade.
 */
export const MODEL = {
  personal: "claude-haiku-5-5",
  professional: "claude-opus-5-5",
} as const;

/**
 * One short reply. Low effort on the professional (Opus 5.5) call: this is a
 * tool-less, short-output drafting task, so deep thinking would only add
 * latency, cost, and truncation risk (max_tokens caps thinking + text together).
 * Opus 5.5 rejects thinking {type:"disabled"} with a 400 — effort is the knob.
 * The "output only the reply text" system rule plus the shared strip keep it clean.
 */
export async function anthropicReply(opts: {
  mode: "personal" | "professional";
  system: string;
  user: string;
}): Promise<string> {
  const isPro = opts.mode === "professional";

  const message = await getClient().messages.create({
    model: isPro ? MODEL.professional : MODEL.personal,
    // A polished 5-minute dictation (~750 words) is ~1k tokens: 1024 truncated it.
    max_tokens: 4096,
    system: opts.system,
    messages: [{ role: "user", content: opts.user }],
    // Opus 5.5 always thinks (adaptive); keep it shallow for this short task.
    // Haiku 5.5 defaults to effort "medium", which is fine as-is.
    ...(isPro ? { output_config: { effort: "low" as const } } : {}),
  });

  const text = message.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");

  return cleanDraft(text);
}
