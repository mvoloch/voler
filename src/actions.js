// Actions on an item: what you did with it (shared, asked another AI, filed a task) and requests you
// handed to an agent (any named key in CLIENT_TOKENS). An agent sees only its own requests and reports back with a
// result; nothing is sent to an agent unless you asked for it on that item.
import { BRAIN_CLIENT } from "./config.js";
import { emit } from "./webhooks.js";

export const ACTION_TYPES = ["share", "ask-claude", "ask-chatgpt", "copy-task", "notion", "agent"];

// Agents that can receive requests: every named client key except the built-in ones.
export const agentNames = (clientTokens) => clientTokens.map((c) => c.name).filter((n) => !["reader", "email", BRAIN_CLIENT].includes(n));

export function listRequests(store, client, status = "pending") {
  const out = [];
  for (const l of store.links) {
    for (const a of l.actions || []) {
      if (a.type !== "agent" || (status && a.status !== status)) continue;
      if (client !== "owner" && a.agent !== client) continue;
      out.push({
        link_id: l.id, action_id: a.id, agent: a.agent, instruction: a.instruction, requested: a.at, status: a.status,
        title: l.title, url: l.url.startsWith("http") ? l.url : "", summary: l.summary, plan: l.deep || null,
      });
    }
  }
  return out;
}

export async function completeRequest(store, linkId, actionId, client, body = {}) {
  const l = store.get(linkId);
  const a = l?.actions?.find((x) => x.id === actionId);
  if (!a || a.type !== "agent") return { status: 404, error: "not found" };
  if (client !== "owner" && client !== a.agent) return { status: 403, error: "this request belongs to another agent" };
  // Already closed: say so, but keep 200 (agents retry on anything other than 200 or 404).
  if (a.status !== "pending") return { status: 200, ok: true, unchanged: true, current: a.status };
  const status = body.status === "declined" ? "declined" : "done";
  const actions = l.actions.map((x) => (x.id === actionId ? { ...x, status, result: String(body.result || "").slice(0, 4000), doneAt: new Date().toISOString() } : x));
  await store.update(linkId, { actions });
  emit("action.completed", { action: actions.find((x) => x.id === actionId), link_id: linkId });
  return { status: 200, ok: true };
}
