import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../scripts/helpers/server.mjs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, readFileSync } from "node:fs";

// The page sets the language before the import. The test copy exposes both dictionaries,
// so it also catches the cases where t() would fall back to English.
const source = readFileSync(new URL("../public/i18n.js", import.meta.url), "utf8");
async function translations(lang) {
  const dom = `const document = { documentElement: { lang: "${lang}" }, querySelectorAll: () => [] };`;
  return import("data:text/javascript;base64," + Buffer.from(dom + "\n" + source + "\nexport { EN, PT };").toString("base64"));
}

test("archiving an item, closing a plan and rejecting in triage use different verbs", async () => {
  for (const lang of ["en", "pt-BR"]) {
    const { t } = await translations(lang);
    const labels = ["archive", "drop", "brainDiscardBtn"].map(key => t(key));
    assert.equal(new Set(labels.map(s => s.split(" ")[0])).size, 3, labels.join(" / "));
    assert.equal(t("brainDiscardAll", 3).split(" ")[0], labels[2].split(" ")[0]);
  }
});

test("Portuguese covers every English key and every mark in the pages", async () => {
  const { EN, PT } = await translations("pt-BR");
  const missing = [];
  const keysEN = new Set(Object.keys(EN));
  function compare(en, pt, prefix = "") {
    for (const [key, value] of Object.entries(en)) {
      if (typeof pt[key] !== typeof value) missing.push(prefix + key);
      else if (typeof value === "object") compare(value, pt[key], prefix + key + ".");
    }
  }
  compare(EN, PT);
  for (const file of ["index", "agent", "projects", "install", "login"]) {
    const html = readFileSync(new URL("../public/" + file + ".html", import.meta.url), "utf8");
    for (const [, keys] of html.matchAll(/data-i18n(?:-html|-attr)?="([^"]+)"/g)) {
      for (const pair of keys.split(";")) {
        const key = pair.split(":").at(-1);
        keysEN.add(key);
        if (typeof PT[key] !== "string") missing.push(file + " → " + key);
      }
    }
  }
  assert.deepEqual(missing, []);
  assert.deepEqual(Object.keys(PT).sort(), [...keysEN].sort());
});

async function checkLanguage(settings, expected, category, checkEdits) {
  const dir = mkdtempSync(join(tmpdir(), "voler-ui-"));
  const owner = randomUUID();
  // One local item without a topic. It triggers neither page reading nor the AI.
  const server = await startServer({ DATA_FILE: join(dir, "links.json"), APP_TOKEN: owner, ...settings }, ["--input-type=module", "-e", `
    import { Store } from "./src/store.js";
    const store = await new Store(process.env.DATA_FILE).load();
    await store.add({ url: "https://example.invalid/", classifiedBy: "rules" });
    await import("./src/server.js");
  `]);
  const get = (path, method = "GET", body) => fetch(server.base + path, {
    method, body: JSON.stringify(body),
    headers: { authorization: "Bearer " + owner, "content-type": "application/json", accept: "application/json, text/event-stream" },
  });
  try {
    const { categories } = await (await get("/api/categories")).json();
    assert.deepEqual(categories.map(c => c.name), [category]);
    for (const path of ["/", "/agent.html", "/login.html", "/projects.html", "/install.html"]) {
      assert.equal((await (await get(path)).text()).match(/<html lang="([^"]+)">/)?.[1], expected, path);
    }
    for (const path of ["/manifest.webmanifest", "/api/config"]) {
      assert.equal((await (await get(path)).json()).lang, expected, path);
    }
    if (checkEdits) await checkEdits(get);
  } finally {
    await server.stop(dir);
  }
}

test("an owner PATCH and MCP save the topic in the server language", async () => {
  for (const [lang, other, alias, expected, work, target] of [
    ["pt-BR", "Outros", "AI", "IA", "Work", "Trabalho"],
    ["en", "Other", "IA", "AI", "Trabalho", "Work"],
  ]) {
    await checkLanguage({ APP_LANG: lang, UI_LANG: lang }, lang, other, async call => {
      const { links: [{ id }] } = await (await call("/api/links")).json();
      const { link } = await (await call("/api/links/" + id, "PATCH", { category: alias })).json();
      const { result } = await (await call("/mcp", "POST", {
        jsonrpc: "2.0", method: "tools/call", id: 1,
        params: { name: "update_link", arguments: { id, category: work } },
      })).json();
      const updated = JSON.parse(result.content[0].text);
      assert.deepEqual([link.category, updated.category], [expected, target]);
      assert.equal(link.locked, true);
    });
  }
});

test("UI_LANG changes only the interface and keeps the default topic", async () => {
  await checkLanguage({ UI_LANG: "pt-BR" }, "pt-BR", "Other");
  await checkLanguage({ APP_LANG: "pt-BR", UI_LANG: "en" }, "en", "Outros");
});

test("without a valid UI_LANG the interface follows APP_LANG", async () => {
  await checkLanguage({}, "en", "Other");
  await checkLanguage({ APP_LANG: "pt-BR" }, "pt-BR", "Outros");
  await checkLanguage({ APP_LANG: "pt-BR", UI_LANG: "xx" }, "pt-BR", "Outros");
});

test("pages have translatable titles, first filter and email example", async () => {
  const { PT } = await translations("pt-BR");
  const page = name => readFileSync(new URL("../public/" + name + ".html", import.meta.url), "utf8");
  for (const name of ["agent", "projects", "install"]) {
    assert.equal(page(name).match(/<title data-i18n="([^"]+)">/)?.[1], name + ".title");
  }
  const index = page("index");
  assert.ok(index.match(/id="open-filters"[^>]*data-i18n="filter"/));
  assert.ok(index.match(/id="mail-input"[^>]*placeholder:more.mailExample/));
  assert.equal(PT.contentType.paper, "artigo científico");
});
