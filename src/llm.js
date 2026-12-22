// Shared Claude calls: model per task, server-side fallback and structured output.
import Anthropic from "@anthropic-ai/sdk";

// Lean defaults: a cheap model to sort, a mid-size model to judge and curate.
export const MODELS = {
  classify: process.env.CLASSIFIER_MODEL || "claude-haiku-5-5",
  analyze: process.env.ANALYSIS_MODEL || "claude-sonnet-5-6",
  curator: process.env.CURATOR_MODEL || "claude-sonnet-5-6",
};

// Only these models accept the server-side fallback when they decline content.
const FALLBACK_MODELS = new Set(["claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-fable-5-1"]);

export function fallbackParams(model) {
  return FALLBACK_MODELS.has(model) ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {};
}

let client;
let appKey = null; // key pasted in the settings screen (takes precedence over the environment variable)

export function setApiKey(key) {
  appKey = key || null;
  client = undefined;
}

export function keySource() {
  if (appKey) return "app";
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return "env";
  return null;
}

export function getClient() {
  if (client !== undefined) return client;
  if (appKey) client = new Anthropic({ apiKey: appKey });
  else client = process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? new Anthropic() : null;
  return client;
}

// Checks the key with a call that costs nothing (listing models).
export async function checkApiKey(key) {
  try {
    await new Anthropic({ apiKey: key, maxRetries: 0, timeout: 15000 }).models.list({ limit: 1 });
    return { ok: true };
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) return { ok: false, error: "key rejected by Anthropic" };
    if (err instanceof Anthropic.APIError) return { ok: false, error: `Anthropic answered ${err.status}` };
    return { ok: false, error: `could not reach Anthropic: ${err.message}` };
  }
}

export class RefusalError extends Error {}

// Asks for JSON matching the schema. content can be text or blocks (e.g. image + text).
export async function structured({ model, system, content, schema, effort = "low", maxTokens = 4000, client: c = getClient() }) {
  if (!c) throw new Error("no Claude API key");
  const request = {
    model,
    max_tokens: maxTokens,
    ...fallbackParams(model),
    output_config: { effort, format: { type: "json_schema", schema } },
    system,
    messages: [{ role: "user", content }],
  };
  let response = await c.beta.messages.create(request);
  // Models after 5.5 can stop without matching the schema. The request is valid, so one more try can succeed.
  if (response.stop_reason === "schema_enforcement_failed") response = await c.beta.messages.create(request);
  if (response.stop_reason === "schema_enforcement_failed") throw new Error("the response did not match the requested format");
  if (response.stop_reason === "refusal") throw new RefusalError("the model declined");
  if (response.stop_reason === "max_tokens") throw new Error("response cut off by the token limit");
  const text = response.content.find((b) => b.type === "text")?.text;
  return { data: JSON.parse(text), model: response.model || model };
}

export function logApiError(context, err) {
  if (err instanceof Anthropic.AuthenticationError) console.error(`${context}: invalid Claude API key`);
  else if (err instanceof Anthropic.RateLimitError) console.error(`${context}: Claude rate limit`);
  else if (err instanceof Anthropic.APIError) console.error(`${context}: error ${err.status}`, err.message);
  else console.error(`${context}:`, err.message);
}
