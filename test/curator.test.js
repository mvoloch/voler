// Tests the agent loop with a simulated Claude client: no network, no cost.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.js";
import { createCurator } from "../src/curator.js";

function fakeClient(script) {
  const calls = [];
  return {
    calls,
    beta: {
      messages: {
        create: async (req) => {
          calls.push(structuredClone(req));
          const step = script[calls.length - 1];
          return typeof step === "function" ? step(req) : step;
        },
      },
    },
  };
}

const toolUse = (id, name, input) => ({ type: "tool_use", id, name, input });

test("agent uses tools, moves links, describes a topic, writes the digest and finishes", async () => {
  const store = await new Store(path.join(os.tmpdir(), `cur-${process.pid}-${Math.random()}.json`)).load();
  const ids = [];
  for (const u of ["https://a.com", "https://b.com", "https://c.com"]) ids.push((await store.add({ url: u, category: "Technology" })).id);
  await store.update(ids[2], { locked: true });

  const client = fakeClient([
    { stop_reason: "tool_use", content: [{ type: "thinking", thinking: "", signature: "x" }, toolUse("t1", "get_overview", {})] },
    (req) => {
      const overview = JSON.parse(req.messages.at(-1).content[0].content);
      assert.equal(overview.total_links, 3);
      return {
        stop_reason: "tool_use",
        content: [
          toolUse("t2", "reassign_links", { link_ids: ids, category: "AI", subtopic: "Agents", reason: "they are about agents" }),
          toolUse("t3", "describe_category", { name: "AI", description: "Models, agents and AI use", subtopics: ["Agents"] }),
        ],
      };
    },
    (req) => {
      const results = req.messages.at(-1).content;
      assert.equal(results.length, 2, "parallel results come back in one message");
      assert.deepEqual(JSON.parse(results[0].content), { moved: 2, skipped_locked_or_unchanged: 1 });
      return { stop_reason: "tool_use", content: [toolUse("t4", "write_digest", { markdown: "# Week\n- item" }), toolUse("t5", "finish", { summary: "Created AI > Agents" })] };
    },
  ]);

  const curator = createCurator(store, { enrich: async () => {} }, { client });
  const report = await curator.run({ reason: "test" });

  assert.equal(client.calls.length, 3);
  assert.equal(client.calls[0].tools.every((t) => t.strict), true);
  assert.equal(client.calls[1].messages[1].content[0].type, "thinking", "the assistant content is sent back whole");
  assert.equal(report.moves, 2);
  assert.equal(report.digest, true);
  assert.equal(report.summary, "Created AI > Agents");
  assert.equal(store.get(ids[0]).category, "AI");
  assert.equal(store.get(ids[0]).subtopic, "Agents");
  assert.equal(store.get(ids[2]).category, "Technology", "a locked link does not move");
  assert.equal(store.taxonomy.AI.subtopics[0], "Agents");
  assert.equal(store.digests.length, 1);
  assert.ok(store.meta.lastCuratorRun);

  const move = store.journal.find((e) => e.action === "move");
  await store.undo(move.id);
  assert.equal(store.get(ids[0]).category, "Technology");
});

test("a response that misses a tool schema is dropped and asked again; twice in a row stops the round", async () => {
  const make = async () => {
    const store = await new Store(path.join(os.tmpdir(), `cur3-${process.pid}-${Math.random()}.json`)).load();
    for (const u of ["https://a.com", "https://b.com", "https://c.com"]) await store.add({ url: u });
    return store;
  };
  const miss = { stop_reason: "schema_enforcement_failed", content: [toolUse("bad", "finish", { summary: "must not run" })] };
  const recovers = fakeClient([miss, { stop_reason: "tool_use", content: [toolUse("t1", "finish", { summary: "Done" })] }]);
  const ok = await createCurator(await make(), { enrich: async () => {} }, { client: recovers }).run({ reason: "test" });
  assert.equal(ok.summary, "Done");
  assert.equal(recovers.calls[1].messages.length, 1, "the bad response stays out of the conversation");
  const stops = fakeClient([miss, miss]);
  const bad = await createCurator(await make(), { enrich: async () => {} }, { client: stops }).run({ reason: "test" });
  assert.equal(stops.calls.length, 2);
  assert.match(bad.summary, /schema_enforcement_failed/);
});

test("agent stops on refusal and refuses to write a digest that is not due", async () => {
  const store = await new Store(path.join(os.tmpdir(), `cur2-${process.pid}-${Math.random()}.json`)).load();
  for (const u of ["https://a.com", "https://b.com", "https://c.com"]) await store.add({ url: u });
  store.digests.unshift({ id: "x", at: new Date().toISOString(), markdown: "recent" });
  const client = fakeClient([
    { stop_reason: "tool_use", content: [toolUse("t1", "write_digest", { markdown: "should not" })] },
    (req) => {
      assert.match(req.messages.at(-1).content[0].content, /not due/);
      assert.equal(req.messages.at(-1).content[0].is_error, true);
      return { stop_reason: "refusal", content: [] };
    },
  ]);
  const report = await createCurator(store, { enrich: async () => {} }, { client }).run();
  assert.equal(store.digests.length, 1);
  assert.match(report.summary, /declined/);
});
