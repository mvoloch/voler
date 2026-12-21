// Action plan (deep dive) with a fake Claude client, the automatic trigger, and agent requests.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deepDive, shouldAutoDeepDive, deepDiveSchema } from "../src/deepdive.js";
import { listRequests, completeRequest, agentNames } from "../src/actions.js";

const PLAN = {
  takeaways: [{ point: "Berth waits predict ETA slips", evidence: "\"queue time explains 40% of delay\"" }],
  applications: [
    { project: "delay-tracker", what_changes: "Add berth queue as a feature", first_step: "Pull queue data for 3 ports", effort: "small", value: "high" },
    { project: "made-up", what_changes: "x", first_step: "x", effort: "small", value: "low" },
  ],
  next_steps: [{ action: "Pull queue data", who: "assistant", effort: "small" }],
  task: {
    title: "Test berth queue feature",
    why: "Queue time explains 40% of ETA delay in the study, and delay-tracker does not use it yet.",
    what: "Add berth queue time as a model feature for three ports. No new data vendors.",
    steps: ["Pull queue data for 3 ports", "Backtest against last quarter"],
    expected: "A backtest showing whether ETA error drops; about two days.",
    changes: "If error drops, queue data becomes a standard input; if not, drop it.",
    done_when: "Backtest result posted with error before and after.",
  },
  ai_prompt: "Research public berth queue datasets",
  share_message: "Queue time explains much of the delay.",
  caveats: ["Single study"],
};

function fakeClient(capture) {
  return { beta: { messages: { create: async (req) => { capture.push(req); return { stop_reason: "end_turn", model: req.model, content: [{ type: "text", text: JSON.stringify(PLAN) }] }; } } } };
}
const projects = [{ name: "delay-tracker", description: "ETA delays", active: true }, { name: "off", description: "x", active: false }];

test("deep dive maps the plan, drops unknown projects, uses Sonnet at medium effort", async () => {
  const calls = [];
  const plan = await deepDive({ url: "file:abc", title: "Report", content: "x".repeat(3000) }, projects, { client: fakeClient(calls) });
  assert.equal(plan.applications.length, 1);
  assert.equal(plan.applications[0].project, "delay-tracker");
  assert.equal(plan.applications[0].firstStep, "Pull queue data for 3 ports");
  assert.equal(plan.nextSteps[0].who, "assistant");
  assert.equal(plan.task.title, "Test berth queue feature");
  assert.equal(plan.task.doneWhen, "Backtest result posted with error before and after.");
  assert.match(plan.task.body, /^### Why\nQueue time explains/);
  assert.match(plan.task.body, /### Steps\n1\. Pull queue data for 3 ports\n2\. Backtest/);
  assert.match(plan.task.body, /### What to expect\n/);
  assert.deepEqual(calls[0].output_config.format.schema.properties.task.required, ["title", "why", "what", "steps", "expected", "changes", "done_when"]);
  assert.equal(plan.basis, "full-text");
  assert.equal(calls[0].model, "claude-sonnet-5-5");
  assert.equal(calls[0].output_config.effort, "medium");
  assert.deepEqual(calls[0].output_config.format.schema.properties.applications.items.properties.project.enum, ["delay-tracker"]);
});

test("a stored PDF goes to Claude as a document; no text at all is reported, not sent", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voler-dd-"));
  fs.writeFileSync(path.join(dir, "h.pdf"), "%PDF-1.4 fake");
  const calls = [];
  await deepDive({ url: "file:h", title: "Doc", file: { stored: "h.pdf", kind: "pdf" } }, projects, { client: fakeClient(calls), filesDir: dir });
  assert.equal(calls[0].messages[0].content[0].type, "document");
  assert.equal(calls[0].messages[0].content[0].source.media_type, "application/pdf");
  const none = await deepDive({ url: "print:x", title: "Empty", content: "" }, projects, { client: fakeClient([]) });
  assert.deepEqual(none, { error: "no-text" });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("automatic deep dive: only worth-reading + high priority, within the daily cap", () => {
  const today = new Date().toISOString();
  const store = { links: Array.from({ length: 10 }, () => ({ deep: { auto: true, at: today } })) };
  const hot = { analysis: { verdict: "read", priority: "high" } };
  assert.equal(shouldAutoDeepDive(hot, { links: [] }), true);
  assert.equal(shouldAutoDeepDive({ analysis: { verdict: "read", priority: "medium" } }, { links: [] }), false);
  assert.equal(shouldAutoDeepDive({ ...hot, deep: {} }, { links: [] }), false, "already has a plan");
  assert.equal(shouldAutoDeepDive(hot, store), false, "daily cap of 10 reached");
  assert.ok(deepDiveSchema([]).properties.applications.items.properties.project.type === "string");
});

test("agent requests: each agent sees only its own, and only it (or the owner) can close it", async () => {
  assert.deepEqual(agentNames([{ name: "reader" }, { name: "atlas" }, { name: "email" }, { name: "echo" }]), ["atlas", "echo"]);
  const link = { id: "L1", url: "https://a.com", title: "A", actions: [
    { id: "aaaaaaaaaaaa", type: "agent", agent: "atlas", instruction: "file a task", status: "pending", at: "t" },
    { id: "bbbbbbbbbbbb", type: "agent", agent: "echo", instruction: "compare", status: "pending", at: "t" },
    { id: "cccccccccccc", type: "share", at: "t" },
  ] };
  const store = { links: [link], get: (id) => (id === "L1" ? link : null), update: async (id, patch) => Object.assign(link, patch) };
  assert.deepEqual(listRequests(store, "atlas").map((r) => r.action_id), ["aaaaaaaaaaaa"]);
  assert.equal(listRequests(store, "owner").length, 2);
  assert.equal((await completeRequest(store, "L1", "bbbbbbbbbbbb", "atlas", { result: "x" })).status, 403);
  assert.equal((await completeRequest(store, "L1", "aaaaaaaaaaaa", "atlas", { result: "Task #12 created" })).status, 200);
  assert.equal(link.actions[0].status, "done");
  assert.equal(link.actions[0].result, "Task #12 created");
  assert.deepEqual(listRequests(store, "atlas"), []);
});
