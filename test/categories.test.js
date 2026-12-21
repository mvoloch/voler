import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { strings } from "../src/i18n.js";
import { migrateCategories } from "../src/store.js";

const en = strings("en").defaultCategories;
const pt = strings("pt-BR").defaultCategories;

function library() {
  const names = [...en, "AI lab"];
  return {
    links: names.flatMap((category, i) => Array.from({ length: i + 1 }, (_, j) =>
      ({ id: i + "-" + j, category, subtopic: "Work", locked: true }))),
    taxonomy: Object.fromEntries(names.map(name => [name, { description: name, subtopics: ["Work"] }])),
    journal: [{ id: "old", changes: [
      { linkId: "0-0", field: "category", from: "Work", to: "AI" },
      { linkId: "0-0", field: "subtopic", from: "AI", to: "Work" },
      { linkId: "0-0", field: "category", from: "AI lab", to: "Other" },
    ] }],
    meta: { keep: true },
  };
}

test("all default topics move together, preserving totals, custom names and subtopics", () => {
  const data = library();
  const result = migrateCategories(data, "pt-BR");
  assert.deepEqual(data, library());
  assert.deepEqual(result.meta, { keep: true, categoryLang: "pt-BR" });
  assert.equal(pt.length, 11);
  assert.deepEqual(Object.keys(result.taxonomy), [...pt, "AI lab"]);
  assert.equal(result.links.length, data.links.length);
  for (const [i, name] of [...pt, "AI lab"].entries()) {
    assert.equal(result.links.filter(l => l.category === name).length, i + 1);
    assert.deepEqual(result.taxonomy[name], data.taxonomy[en[i] ?? name]);
  }
  assert.ok(result.links.every(l => l.subtopic === "Work" && l.locked));
  assert.deepEqual(result.journal[0].changes, [
    { linkId: "0-0", field: "category", from: "Trabalho", to: "IA" },
    data.journal[0].changes[1],
    { linkId: "0-0", field: "category", from: "AI lab", to: "Outros" },
  ]);
});

test("when both spellings exist the destination wins and subtopics are united in either order", () => {
  const data = library();
  data.taxonomy = {
    AI: { description: "source", subtopics: ["X", "Y"] },
    IA: { description: "target", subtopics: ["Y", "Z"] },
    Trabalho: { description: "", subtopics: [] },
    Work: { description: "fallback", subtopics: ["X"] },
  };
  assert.deepEqual(migrateCategories(data, "pt-BR").taxonomy, {
    IA: { description: "target", subtopics: ["Y", "Z", "X"] },
    Trabalho: { description: "fallback", subtopics: ["X"] },
  });
});

test("en → pt-BR → en preserves the hash including legacy mixed-language journal entries", () => {
  const data = library();
  data.journal[0].changes.push({ linkId: "0-0", field: "category", from: "IA", to: "AI" });
  const hash = ({ links, taxonomy, journal }) => createHash("sha256")
    .update(JSON.stringify([links.map(l => [l.category, l.subtopic]), taxonomy, journal])).digest("hex");
  const before = hash(data);
  const translated = migrateCategories(data, "pt-BR");
  assert.deepEqual(translated.journal[0].changes.at(-1), { linkId: "0-0", field: "category", from: "IA", to: "IA" });
  const back = migrateCategories(JSON.parse(JSON.stringify(translated)), "en");
  assert.equal(hash(back), before);
});

function runInLanguage(t, lang, script, data = library()) {
  const dir = mkdtempSync(join(tmpdir(), "voler-lang-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "links.json");
  writeFileSync(file, JSON.stringify(data));
  return () => {
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { Store } from "./src/store.js";
      const store = await new Store(process.env.DATA_FILE).load();
      ${script}
    `], { env: { APP_LANG: lang, DATA_FILE: file } });
    return { data: JSON.parse(readFileSync(file, "utf8")), inode: statSync(file).ino };
  };
}

test("load persists once before returning and undo uses the translated journal", t => {
  const load = runInLanguage(t, "pt-BR", "");
  const first = load();
  assert.equal(first.data.meta.categoryLang, "pt-BR");
  assert.equal(first.data.links[0].category, "IA");
  assert.deepEqual(load(), first);
  const undo = runInLanguage(t, "pt-BR", `
    await store.undo("old");
    assert.equal(store.links[0].category, "Trabalho");
    const { classify } = await import("./src/classify.js");
    const page = { url: "https://example.invalid/" };
    const result = await classify(page, []);
    assert.equal(result.classifiedBy, "keywords");
    assert.equal(result.category, "Outros");
    assert.equal((await store.add(page)).category, "Outros");
  `);
  assert.equal(undo().data.links[0].category, "Outros");
});

test("undo never puts an old spelling back into the taxonomy or a link", t => {
  const data = library();
  data.journal.push({ id: "topic", changes: [{ kind: "taxonomy", name: "AI",
    from: { description: "before", subtopics: [] }, to: data.taxonomy.AI }] });
  const { data: translated } = runInLanguage(t, "pt-BR", 'await store.undo("topic");', data)();
  assert.equal(translated.taxonomy.IA.description, "before");
  assert.ok(!("AI" in translated.taxonomy));
  data.journal.push({ id: "alias", changes: [{ field: "category", linkId: "0-0", from: "IA", to: "AI" }] });
  const back = migrateCategories(migrateCategories(data, "pt-BR"), "en");
  assert.equal(runInLanguage(t, "en", 'await store.undo("alias");', back)().data.links[0].category, "AI");
});

test("classifier localizes model topics only and both prompts request the instance language", t => {
  for (const lang of ["pt-BR", "en"]) {
    runInLanguage(t, lang, `
      import { classify, keywordClassify } from "./src/classify.js";
      import { analyzeForProjects } from "./src/analyze.js";
      import { setApiKey, getClient } from "./src/llm.js";
      const pt = process.env.APP_LANG === "pt-BR";
      const alias = pt ? "AI" : "IA";
      const expected = pt ? "IA" : "AI";
      const other = pt ? "Outros" : "Other";
      const page = { url: "https://example.invalid/" };
      const prompts = [];
      setApiKey("fake");
      let category = alias;
      getClient().beta.messages.create = async ({ system }) => {
        prompts.push(system);
        const text = JSON.stringify({ category, subtopic: alias, projects: [] });
        return { content: [{ type: "text", text }] };
      };
      const item = await classify(page, []);
      assert.equal(item.category, expected);
      assert.equal(item.subtopic, alias);
      await analyzeForProjects(page, [{ name: "Demo", active: true }]);
      assert.equal(prompts.length, 2);
      for (const prompt of prompts) assert.ok(prompt.includes(pt ? "português do Brasil" : "English"));
      category = pt ? "Other" : "Outros";
      assert.equal((await classify(page, [])).category, other);
      assert.equal(keywordClassify({ ...page, title: alias }).category, expected);
      assert.equal(keywordClassify(page).category, other);
    `)();
  }
});

test("curator localizes reassignment, topic creation and rename, preserving same-topic renames", t => {
  for (const lang of ["pt-BR", "en"]) {
    runInLanguage(t, lang, `
      import { createCurator } from "./src/curator.js";
      const pt = process.env.APP_LANG === "pt-BR";
      const [alias, expected, work, target] = pt ? ["AI", "IA", "Work", "Trabalho"] : ["IA", "AI", "Trabalho", "Work"];
      const add = name => store.add({ url: "https://example.invalid/" + name, category: name, classifiedBy: "test" });
      const a = await add("A"), b = await add("B");
      await add("C");
      await store.setTaxonomy("test", "B", { description: "keep" });
      const tool = (name, input) => ({ type: "tool_use", id: name, name, input });
      const content = [
        tool("reassign_links", { link_ids: [a.id], category: alias, subtopic: alias, reason: "move" }),
        tool("describe_category", { name: alias, description: "new", subtopics: [alias] }),
        tool("rename_category", { from: "B", to: work, reason: "rename" }),
        tool("rename_category", { from: expected, to: alias, reason: "same" }),
        tool("finish", { summary: "done" }),
      ];
      const client = { beta: { messages: { create: async () => ({ stop_reason: "tool_use", content }) } } };
      await createCurator(store, {}, { client }).run();
      assert.deepEqual([a.category, a.subtopic, b.category], [expected, alias, target]);
      assert.deepEqual(Object.keys(store.taxonomy), [expected, target]);
      assert.equal(store.taxonomy[expected].description, "new");
      assert.equal(store.taxonomy[target].description, "keep");
    `, { links: [], journal: [], taxonomy: {} })();
  }
});

test("adding a link with an explicit default alias respects the current language", t => {
  const { data } = runInLanguage(t, "pt-BR", `
    await store.add({ url: "https://example.invalid/", category: "AI" });
  `)();
  assert.equal(data.links[0].category, "IA");
});

test("an old journal stays reversible after the last link has been removed", () => {
  const data = { links: [], taxonomy: {}, journal: [{ id: "deleted", changes: [
    { field: "category", linkId: "gone", from: "IA", to: "AI" },
  ] }] };
  const translated = migrateCategories(data, "pt-BR");
  assert.deepEqual(migrateCategories(translated, "en").journal, data.journal);
});

test("first marking in the same language leaves a legacy mixed journal untouched, so a later switch round-trips", () => {
  const data = library();
  data.journal[0].changes.push({ linkId: "0-0", field: "category", from: "IA", to: "AI" });
  const original = structuredClone(data.journal);
  const marked = migrateCategories(data, "en");
  assert.deepEqual(marked.journal, original);
  assert.equal(marked.meta.categoryJournal, undefined);
  assert.equal(marked.meta.categoryLang, "en");
  const back = migrateCategories(migrateCategories(marked, "pt-BR"), "en");
  assert.deepEqual(back.journal, original);
  const pt2 = migrateCategories(back, "pt-BR");
  assert.deepEqual(pt2.journal[0].changes.at(-1), { linkId: "0-0", field: "category", from: "IA", to: "IA" });
  assert.deepEqual(pt2.journal[0].changes[0], { linkId: "0-0", field: "category", from: "Trabalho", to: "IA" });
});
