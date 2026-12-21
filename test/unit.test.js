import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { Store, extractUrl, extractUrls, normalizeUrl, readingBucket, suggest } from "../src/store.js";
import { parseHtml, isPrivateIp } from "../src/extract.js";
import { keywordClassify } from "../src/classify.js";

const tmpStore = () => new Store(path.join(os.tmpdir(), `voler-${process.pid}-${Math.random()}.json`)).load();

test("extracts the link from text shared on Android", () => {
  assert.equal(extractUrl(null, "Look at this https://example.com/a?b=1. Great read"), "https://example.com/a?b=1");
  assert.equal(extractUrl("", "no link here"), null);
});

test("strips tracking parameters", () => {
  assert.equal(normalizeUrl("https://www.x.com/p/?utm_source=wa&id=2#top"), normalizeUrl("https://x.com/p?id=2"));
});

test("reads title, description, publish date and length from HTML", () => {
  const html = `<html lang="pt-BR"><head><title>T &amp; C</title><meta name="description" content="Desc here">
    <meta property="article:published_time" content="2026-10-01T10:00:00Z"><meta property="og:site_name" content="Site X">
    </head><body><p>${"word ".repeat(440)}</p></body></html>`;
  const r = parseHtml(html);
  assert.equal(r.title, "T & C");
  assert.equal(r.description, "Desc here");
  assert.equal(r.publishedAt, "2026-10-01T10:00:00.000Z");
  assert.equal(r.siteName, "Site X");
  assert.equal(r.lang, "pt");
  assert.ok(r.wordCount >= 440);
});

test("ignores invalid or future publish dates", () => {
  assert.equal(parseHtml(`<meta property="article:published_time" content="yesterday">`).publishedAt, "");
  assert.equal(parseHtml(`<meta property="article:published_time" content="2099-01-01">`).publishedAt, "");
});

test("blocks internal IPs", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.0.1", "172.20.0.1", "169.254.169.254", "::1"]) assert.ok(isPrivateIp(ip), ip);
  assert.ok(!isPrivateIp("8.8.8.8"));
});

test("keyword classification without an API key", () => {
  assert.equal(keywordClassify({ title: "How AI agents and LLMs change work" }).category, "AI");
  assert.equal(keywordClassify({ title: "Chocolate cake recipe" }).category, "Other");
  assert.equal(keywordClassify({ url: "https://youtu.be/abc", title: "x" }).contentType, "video");
});

test("reading-time buckets", () => {
  assert.equal(readingBucket(3), "quick");
  assert.equal(readingBucket(10), "medium");
  assert.equal(readingBucket(40), "long");
  assert.equal(readingBucket(0), "");
});

test("store: adds, dedupes, filters by date and sub-topic, counts", async () => {
  const s = await tmpStore();
  const a = await s.add({ url: "https://a.com/x?utm_source=1", category: "AI" });
  const b = await s.add({ url: "https://b.com", category: "Work" });
  await s.update(b.id, { subtopic: "Clients", contentType: "video", readingMinutes: 3 });
  assert.equal(s.findByUrl("https://www.a.com/x").id, a.id);
  await s.update(a.id, { status: "read" });
  assert.ok(s.get(a.id).readAt);
  assert.equal(s.query({ status: "unread" }).length, 1);
  assert.equal(s.query({ subtopic: "Clients" }).length, 1);
  assert.equal(s.query({ type: "video", length: "quick" }).length, 1);
  assert.equal(s.query({ from: new Date(Date.now() + 60000).toISOString() }).length, 0);
  assert.deepEqual(s.facets(s.links).type, { video: 1 });
  assert.deepEqual(s.categories().find((c) => c.name === "Work").subtopics.map((x) => x.name), ["Clients"]);
  assert.equal((await new Store(s.file).load()).links.length, 2);
});

test("agent changes respect locked links and can be undone", async () => {
  const s = await tmpStore();
  const a = await s.add({ url: "https://a.com", category: "Technology" });
  const b = await s.add({ url: "https://b.com", category: "Technology" });
  await s.update(b.id, { locked: true });
  const entry = await s.applyChanges("curator", "move", "test", [
    { linkId: a.id, field: "category", to: "AI" },
    { linkId: b.id, field: "category", to: "AI" },
    { linkId: a.id, field: "url", to: "https://evil.com" },
  ]);
  assert.equal(entry.changes.length, 1);
  assert.equal(s.get(a.id).category, "AI");
  assert.equal(s.get(b.id).category, "Technology");
  assert.equal(s.get(a.id).url, "https://a.com");
  await s.undo(entry.id);
  assert.equal(s.get(a.id).category, "Technology");
  assert.equal(await s.undo(entry.id), null);
});

test("taxonomy changes are journaled and reversible", async () => {
  const s = await tmpStore();
  const e = await s.setTaxonomy("curator", "AI", { description: "Models and agents", subtopics: ["Agents"] });
  assert.equal(s.taxonomy.AI.description, "Models and agents");
  await s.undo(e.id);
  assert.equal(s.taxonomy.AI, undefined);
});

test("extracts several links from a WhatsApp message, without repeats", () => {
  const msg = "Read https://a.com/1, then https://b.com/2. Again: https://a.com/1";
  assert.deepEqual(extractUrls(msg), ["https://a.com/1", "https://b.com/2"]);
  assert.deepEqual(extractUrls("nothing"), []);
});

test("suggestions fit the available time and favor dated content", async () => {
  const s = await tmpStore();
  const long = await s.add({ url: "https://long.com" });
  const dated = await s.add({ url: "https://dated.com" });
  const evergreen = await s.add({ url: "https://ever.com" });
  const read = await s.add({ url: "https://read.com" });
  await s.update(long.id, { readingMinutes: 40 });
  await s.update(dated.id, { readingMinutes: 6, timeliness: "dated" });
  await s.update(evergreen.id, { readingMinutes: 8, timeliness: "evergreen" });
  await s.update(read.id, { readingMinutes: 5, status: "read" });
  const picks = suggest(s.links, { minutes: 10 });
  assert.deepEqual(picks.map((p) => p.url), ["https://dated.com", "https://ever.com"]);
  assert.match(picks[0].reason, /dated/);
});

test("data saved by the Portuguese-only version is mapped to English values on load", async () => {
  const { Store } = await import("../src/store.js");
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "voler-legacy-"));
  const file = path.join(dir, "links.json");
  await fs.writeFile(file, JSON.stringify({ links: [{
    id: "a1", url: "https://example.com/x", title: "X", status: "unread", category: "IA", createdAt: "2026-11-01T00:00:00Z",
    contentType: "artigo", intent: "estudar", timeliness: "datado", source: "leitor",
    analysis: { verdict: "talvez", priority: "média", basis: "título", reason: "r", projects: [], action: "" },
    readerStatus: { status: "verificação", at: "2026-11-01T00:00:00Z" },
  }, { id: "a2", category: "IA aplicada" }] }));
  const store = await new Store(file).load();
  const l = store.links[0];
  assert.deepEqual([l.contentType, l.intent, l.timeliness, l.source], ["article", "study", "dated", "reader"]);
  assert.deepEqual([l.analysis.verdict, l.analysis.priority, l.analysis.basis], ["maybe", "medium", "title"]);
  assert.equal(l.readerStatus.status, "verification");
  assert.equal(l.category, "AI", "built-in topics follow the server language");
  assert.equal(store.get("a2").category, "IA aplicada", "custom topics stay as they are");
  await fs.rm(dir, { recursive: true, force: true });
});

test("keeps a closing parenthesis that belongs to the URL, drops sentence punctuation", async () => {
  const { extractUrl, extractUrls, trimUrl } = await import("../src/store.js");
  assert.equal(extractUrl("https://en.wikipedia.org/wiki/Mercury_(planet)"), "https://en.wikipedia.org/wiki/Mercury_(planet)");
  assert.equal(extractUrl("Read this: https://en.wikipedia.org/wiki/Mercury_(planet)."), "https://en.wikipedia.org/wiki/Mercury_(planet)");
  assert.equal(extractUrl("(see https://en.wikipedia.org/wiki/Mercury_(planet))"), "https://en.wikipedia.org/wiki/Mercury_(planet)");
  assert.equal(extractUrl("(see https://example.com/a)"), "https://example.com/a");
  assert.deepEqual(extractUrls("a https://x.com/1, b https://x.com/2! c https://x.com/q?a=[1]"), ["https://x.com/1", "https://x.com/2", "https://x.com/q?a=[1]"]);
  assert.equal(trimUrl("https://example.com/a)]."), "https://example.com/a");
});
