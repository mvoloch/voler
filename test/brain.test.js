// Brain triage: the queue, the reading, the owner's decision, filing, and the text kept for the Brain.
import "../scripts/helpers/zone.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../scripts/helpers/server.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Store } from "../src/store.js";
import { createPipeline, publicLink, needsText } from "../src/pipeline.js";
import { agentNames } from "../src/actions.js";
import { brainQueue, textHash, markNudged, decide, recentNudges } from "../src/brain.js";

const OWNER = "o".repeat(32), BRAIN = "c".repeat(24), ATLAS = "j".repeat(24), READER = "r".repeat(24);
const EMAIL = "e".repeat(24), CLAUDE = "a".repeat(24);
const fakeOwner = crypto.randomUUID();
const internal = [["brain", BRAIN], ["reader", READER], ["email", EMAIL]];
let server, dir, base;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "voler-brain-"));
  server = await startServer({ ...process.env, APP_TOKEN: OWNER, BRAIN_READERS: "atlas", CLIENT_TOKENS: `brain:${BRAIN},atlas:${ATLAS},reader:${READER},email:${EMAIL},claude:${CLAUDE},OwNeR :${fakeOwner}`, DATA_FILE: path.join(dir, "links.json"),
      EMAIL_ALLOWED_FROM: "sender@example.com",
      ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", DEEP_DIVE_AUTO: "off" });
  base = server.base;
});
after(async () => { await server?.stop(dir); });

const call = (key, method, p, body) => fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
const savedText = "x".repeat(450);
const save = async (url, content = savedText) => (await (await call(OWNER, "POST", "/api/links", { url, content })).json()).link.id;
const reading = (over = {}) => ({ suggestion: "keep", reading: "r", keep: ["a"], reason: "why", model: "sonnet", basis: "text", ...over });

test("CLIENT_TOKENS ignores the reserved owner name after normalization", async () => {
  assert.equal((await call(OWNER, "GET", "/export.json")).status, 200);
  const response = await fetch(base + "/export.json", {
    headers: { authorization: `Bearer ${fakeOwner}` }, redirect: "manual",
  });
  assert.equal(response.status, 303);
  assert.match(response.headers.get("location"), /^\/login\.html\?/);
  assert.equal((await call(fakeOwner, "GET", "/api/email-senders")).status, 401);
});

test("the Brain key is not an agent", () => {
  assert.deepEqual(agentNames([{ name: "brain" }, { name: "atlas" }, { name: "reader" }]), ["atlas"]);
});

test("PUT brain validates enums, truncates, and never erases the owner's decision", async () => {
  const id = await save("https://example.com/a");
  assert.equal((await call(BRAIN, "PUT", `/api/links/${id}/brain`, reading({ suggestion: "maybe" }))).status, 400);
  assert.equal((await call(BRAIN, "PUT", `/api/links/${id}/brain`, reading({ basis: "guess" }))).status, 400);
  const long = reading({ reading: "r".repeat(3000), keep: Array.from({ length: 9 }, () => "k".repeat(500)), reason: "z".repeat(900), model: "m".repeat(100) });
  const ok = await (await call(BRAIN, "PUT", `/api/links/${id}/brain`, long)).json();
  assert.equal(ok.brain.reading.length, 1500);
  assert.equal(ok.brain.keep.length, 6);
  assert.equal(ok.brain.keep[0].length, 300);
  assert.equal(ok.brain.reason.length, 500);
  assert.equal(ok.brain.model.length, 60);
  assert.ok(ok.brain.readAt);
  assert.equal((await call(OWNER, "POST", `/api/links/${id}/brain/decision`, { decision: "keep" })).status, 200);
  const again = await (await call(BRAIN, "PUT", `/api/links/${id}/brain`, reading({ suggestion: "discard" }))).json();
  assert.equal(again.brain.decision, "keep");
  assert.ok(again.brain.decidedAt);
  assert.equal(again.brain.suggestion, "discard");
});

test("the owner can decide without a reading; discard archives and an empty decision undoes it", async () => {
  const id = await save("https://example.com/b");
  assert.equal((await call(BRAIN, "POST", `/api/links/${id}/brain/decision`, { decision: "keep" })).status, 409);
  assert.equal((await call(ATLAS, "POST", `/api/links/${id}/brain/decision`, { decision: "keep" })).status, 403);
  assert.equal((await call(ATLAS, "PUT", `/api/links/${id}/brain`, reading())).status, 403);
  assert.equal((await call(OWNER, "POST", `/api/links/${id}/brain/decision`, { decision: "maybe" })).status, 400);
  const d = await (await call(OWNER, "POST", `/api/links/${id}/brain/decision`, { decision: "discard" })).json();
  assert.equal(d.link.status, "archived");
  assert.equal(d.brain.decision, "discard");
  const u = await (await call(OWNER, "POST", `/api/links/${id}/brain/decision`, { decision: "" })).json();
  assert.equal(u.link.status, "unread");
  assert.equal(u.brain?.decision, undefined);
});

test("an item archived by hand stays archived when a discard is undone", async () => {
  const id = await save("https://example.com/c");
  await call(OWNER, "PATCH", `/api/links/${id}`, { status: "archived" });
  await call(OWNER, "POST", `/api/links/${id}/brain/decision`, { decision: "discard" });
  const u = await (await call(OWNER, "POST", `/api/links/${id}/brain/decision`, { decision: "" })).json();
  assert.equal(u.link.status, "archived");
});

test("keep, queue, filed", async () => {
  const id = await save("https://example.com/d");
  await call(OWNER, "POST", `/api/links/${id}/brain/decision`, { decision: "keep" });
  let q = await (await call(BRAIN, "GET", "/api/brain/queue")).json();
  assert.ok(q.toFile.some((i) => i.id === id));
  assert.ok(!q.toRead.some((i) => i.id === id));
  assert.equal((await call(ATLAS, "GET", "/api/brain/queue")).status, 403);
  const f = await (await call(BRAIN, "POST", `/api/links/${id}/brain/filed`, { path: "conhecimento/x.md".padEnd(300, "x") })).json();
  assert.ok(f.brain.filedAt);
  assert.equal(f.brain.filedPath.length, 200);
  q = await (await call(OWNER, "GET", "/api/brain/queue")).json();
  assert.ok(!q.toFile.some((i) => i.id === id));
});

test("queue carries text and textHash; a reading of the current text leaves the queue; lists never show pageText", async () => {
  const id = await save("https://example.com/e");
  const g = await (await call(OWNER, "GET", `/api/links/${id}`)).json();
  assert.equal(g.link.content, savedText);
  let q = await (await call(BRAIN, "GET", "/api/brain/queue?limit=500")).json();
  const item = q.toRead.find((i) => i.id === id);
  assert.equal(item.text, savedText);
  assert.equal(item.textHash, crypto.createHash("sha256").update(savedText).digest("hex").slice(0, 16));
  await call(BRAIN, "PUT", `/api/links/${id}/brain`, reading({ textHash: item.textHash }));
  q = await (await call(BRAIN, "GET", "/api/brain/queue?limit=500")).json();
  assert.ok(!q.toRead.some((i) => i.id === id), "read with the current text");
  const list = await (await call(OWNER, "GET", "/api/links?brain=triage")).json();
  assert.ok(list.links.some((l) => l.id === id));
  assert.ok(list.links.every((l) => !("pageText" in l) && !("content" in l)));
  await call(OWNER, "POST", `/api/links/${id}/brain/decision`, { decision: "discard" });
  assert.equal((await (await call(OWNER, "GET", "/api/links?brain=triage")).json()).links.some((l) => l.id === id), false);
});

test("the queue orders by best project score, then newest; stale readings come back", async () => {
  const store = await new Store(path.join(dir, "unit.json")).load();
  const mk = (id, score, createdAt, extra = {}) => ({ id, url: `https://e.com/${id}`, title: id, createdAt, content: "t", analysis: score === null ? null : { projects: [{ name: "p", score }] }, ...extra });
  store.links = [mk("low", 20, "2026-01-03"), mk("high-old", 90, "2026-01-01"), mk("high-new", 90, "2026-01-02"), mk("none", null, "2026-01-04"),
    mk("stale", 10, "2026-01-05", { brain: { reading: "r", suggestion: "keep", textHash: "0000000000000000" } }),
    mk("fresh", 99, "2026-01-06", { brain: { reading: "r", suggestion: "keep", textHash: textHash("t") } }),
    mk("decided", 99, "2026-01-07", { brain: { decision: "discard" } })];
  assert.deepEqual(brainQueue(store).toRead.map((i) => i.id), ["high-new", "high-old", "low", "stale", "none"]);
  assert.equal(brainQueue(store, 2).toRead.length, 2);
});

test("publicLink hides pageText and enrich keeps the page text", async () => {
  assert.equal("pageText" in publicLink({ id: "1", content: "c", pageText: "p" }), false);
  const store = await new Store(path.join(dir, "pipe.json")).load();
  const page = { title: "T", description: "", text: "page body ".repeat(100), publishedAt: "", siteName: "", wordCount: 200, lang: "en" };
  let seen;
  const pipeline = createPipeline(store, { fetchPage: async (u, o) => { seen = o; return page; } });
  const { link } = await pipeline.saveLink({ url: "https://example.com/stub", source: "test" });
  await pipeline.enrich(link.id);
  assert.equal(store.get(link.id).pageText, page.text.slice(0, 15000));
  assert.ok(seen.maxText >= 15000);
  // refreshPageText changes only the text
  const before = { ...store.get(link.id) };
  page.text = "new body ".repeat(50);
  await pipeline.refreshPageText(link.id);
  const after = store.get(link.id);
  assert.equal(after.pageText, page.text);
  assert.equal(after.category, before.category);
  assert.equal(after.locked, before.locked);
  assert.equal(after.attempts, before.attempts);
  // a page that no longer opens does not wipe the stored text
  page.text = "";
  await pipeline.refreshPageText(link.id);
  assert.equal(store.get(link.id).pageText, "new body ".repeat(50));
});

test("a social login wall counts as missing text, even when it is long", async () => {
  const wall = "Instagram Log In Sign Up Never miss a post from someone Sign up for Instagram to stay in the loop. " + "x ".repeat(400);
  assert.equal(needsText("https://www.instagram.com/reel/abc/", wall, { title: "Instagram" }), true);
  assert.equal(needsText("https://www.instagram.com/reel/abc/", "a real caption ".repeat(40), { title: "t" }), false);
  assert.equal(needsText("https://example.com/a", wall, { title: "t" }), false); // only social sites
  assert.equal(needsText("https://www.linkedin.com/posts/x", "short", { title: "t" }), true);
  const store = await new Store(path.join(dir, "wall.json")).load();
  const pipeline = createPipeline(store, { fetchPage: async () => ({ title: "Instagram", text: wall }) });
  const { link } = await pipeline.saveLink({ url: "https://www.instagram.com/reel/abc/", source: "test" });
  await store.update(link.id, { needsContent: false });
  await pipeline.refreshPageText(link.id);
  assert.equal(store.get(link.id).needsContent, true);
});

// ---- the Brain discards by itself, within strict gates ----
const hashOf = (t) => crypto.createHash("sha256").update(t).digest("hex").slice(0, 16);
const readDiscard = async (id, over = {}) => (await call(BRAIN, "PUT", `/api/links/${id}/brain`, reading({ suggestion: "discard", model: "sonnet+source", textHash: hashOf(savedText), ...over }))).json();
const cdec = (id, decision) => call(BRAIN, "POST", `/api/links/${id}/brain/decision`, { decision });

for (const [name, key] of internal) {
  test(`${name} cannot use MCP with a header or a URL key`, async () => {
    const statuses = [];
    for (const pathKey of [false, true]) {
      const headers = { accept: "application/json, text/event-stream", "content-type": "application/json" };
      if (!pathKey) headers.authorization = `Bearer ${key}`;
      const r = await fetch(base + (pathKey ? "/mcp/" + key : "/mcp"), {
        method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      statuses.push(r.status);
    }
    assert.deepEqual(statuses, [403, 403]);
  });

  test(`${name} rejects every other authenticated route, including new paths`, async () => {
    const denied = ["GET /api/projects", "GET /api/actions", "POST /api/files", "POST /api/ingest",
      "GET /export.json", "GET /api/unknown", "GET /", "PUT /api/links", "GET /api/email"];
    if (key !== EMAIL) denied.push("POST /api/email");
    if (key !== BRAIN) denied.push("GET /api/brain/queue", "GET /api/brain/nudges");
    if (key !== READER) denied.push("POST /api/links", "GET /api/links?readerQueue=1");
    denied.push("GET /api/links", "GET /api/links?readerQueue=0");
    const unexpected = [];
    for (const route of denied) {
      const [method, p] = route.split(" ");
      const r = await call(key, method, p, method === "GET" ? undefined : {});
      if (r.status !== 403 || (await r.json()).error !== "not allowed") unexpected.push([route, r.status]);
    }
    assert.deepEqual(unexpected, []);
  });

  test(`${name} cannot access unrelated item routes`, async () => {
    const id = await save(`http://127.0.0.1/permissions-${name}`);
    const denied = ["GET", "PATCH", "DELETE", "POST analyze", "POST reclassify", "POST deep",
      "POST actions", "POST actions/aaaaaaaaaaaa", "POST notion", "POST text"];
    if (key !== READER) denied.push("POST reader");
    if (key !== BRAIN) denied.push("PUT brain", "POST brain/decision", "POST brain/filed", "POST brain/unfiled", "POST brain/nudged");
    const unexpected = [];
    for (const route of denied) {
      const [method, suffix] = route.split(" ");
      const p = `/api/links/${id}` + (suffix ? "/" + suffix : "");
      const r = await call(key, method, p, method === "GET" ? undefined : {});
      if (r.status !== 403 || (await r.json()).error !== "not allowed") unexpected.push([route, r.status]);
    }
    assert.deepEqual(unexpected, []);
  });
}

test("reader can list missing text, submit a capture and mark it partial", async () => {
  const url = "http://127.0.0.1/reader-contract";
  const id = await save(url, "short");
  await call(OWNER, "PATCH", `/api/links/${id}`, { needsContent: true });
  const r = await call(READER, "GET", "/api/links?needsContent=1&status=unread&limit=30&readerQueue=1");
  assert.equal(r.status, 200);
  assert.ok((await r.json()).links.some((l) => l.id === id));
  assert.equal((await call(READER, "POST", "/api/links", { url, content: savedText, source: "reader" })).status, 200);
  assert.equal((await call(READER, "POST", `/api/links/${id}/reader`, { status: "partial" })).status, 200);
  const disk = await new Store(path.join(dir, "links.json")).load();
  assert.equal(disk.get(id).content, savedText);
  assert.equal(disk.get(id).readerStatus.status, "partial");
  await readDiscard(id);
  assert.equal((await cdec(id, "discard")).status, 409);
});

test("email can deliver a raw message", async () => {
  const r = await fetch(base + "/api/email", {
    method: "POST", headers: { authorization: `Bearer ${EMAIL}`, "content-type": "message/rfc822", "x-envelope-from": "sender@example.com" },
    body: "From: sender@example.com\r\nSubject: A link\r\n\r\nhttp://127.0.0.1/mail-contract",
  });
  assert.equal(r.status, 201);
  assert.equal((await r.json()).saved.length, 1);
});

test("brain reads the queue, records a reading, discards and files a kept item", async () => {
  const id = await save("http://127.0.0.1/brain-discard");
  const kept = await save("http://127.0.0.1/brain-keep");
  await call(OWNER, "POST", `/api/links/${kept}/brain/decision`, { decision: "keep" });
  const queue = await call(BRAIN, "GET", "/api/brain/queue?limit=50");
  assert.equal(queue.status, 200);
  const { toRead, toFile } = await queue.json();
  assert.ok(toFile.some((l) => l.id === kept));
  const { textHash } = toRead.find((l) => l.id === id);
  const put = await call(BRAIN, "PUT", `/api/links/${id}/brain`, reading({ suggestion: "discard", model: "sonnet+source", textHash }));
  assert.equal(put.status, 200);
  const discard = await cdec(id, "discard");
  assert.equal(discard.status, 200);
  assert.equal((await discard.json()).link.status, "archived");
  const filed = await call(BRAIN, "POST", `/api/links/${kept}/brain/filed`, { path: "conhecimento/kept.md" });
  assert.equal(filed.status, 200);
  assert.equal((await filed.json()).brain.filedPath, "conhecimento/kept.md");
});

test("the Brain cannot discard without the primary source or after a failed capture", async () => {
  const id = await save("https://example.com/auto-capture");
  for (const model of ["", "sonnet", "sonnet+source-extra"]) {
    await readDiscard(id, { model });
    const r = await cdec(id, "discard");
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "not discarded: the primary source was not opened");
  }
  assert.equal((await readDiscard(id)).brain.model, "sonnet+source");
  for (const status of ["login", "verification", "no-text", "error", "partial"]) {
    assert.equal((await call(READER, "POST", `/api/links/${id}/reader`, { status })).status, 200);
    const r = await cdec(id, "discard");
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "not discarded: the capture failed or was incomplete");
  }
  const q = await (await call(BRAIN, "GET", "/api/brain/queue")).json();
  assert.ok(!q.toDiscard.some((i) => i.id === id));
  const owner = await call(OWNER, "POST", `/api/links/${id}/brain/decision`, { decision: "discard" });
  assert.equal(owner.status, 200);
  assert.equal((await owner.json()).brain.decidedBy, "owner");
});

test("partial stores short captured text without changing needsContent", async () => {
  const id = await save("http://127.0.0.1/partial", "x".repeat(50));
  const get = async () => (await (await call(OWNER, "GET", `/api/links/${id}`)).json()).link;
  const content = "A saved caption with no text from the other cards. ".repeat(2).trim();
  for (const needsContent of [true, false]) {
    await call(OWNER, "PATCH", `/api/links/${id}`, { needsContent });
    const r = await call(READER, "POST", `/api/links/${id}/reader`, { status: "partial", content: needsContent ? content : "shorter" });
    assert.equal(r.status, 200);
    const link = await get();
    assert.equal(link.readerStatus.status, "partial");
    assert.equal(link.needsContent, needsContent);
    assert.equal(link.content, content);
  }
});

for (const [name, key] of [["reader", READER], ["Atlas", ATLAS]]) {
  test(`longer text from ${name} preserves partial and blocks automatic discard`, async () => {
    const url = `http://127.0.0.1/partial-${name}`;
    const id = await save(url, "caption");
    const item = `/api/links/${id}`;
    const get = async () => (await (await call(OWNER, "GET", item)).json()).link;
    assert.equal((await call(READER, "POST", item + "/reader", { status: "partial" })).status, 200);
    const before = await get();
    assert.equal(before.readerStatus.status, "partial");
    const res = await call(key, "POST", "/api/links", { url, content: savedText });
    assert.equal(res.status, 200);
    const after = await get();
    assert.equal(after.content, savedText);
    assert.equal(after.needsContent, false);
    assert.deepEqual(after.readerStatus, before.readerStatus);
    await readDiscard(id);
    const decision = await cdec(id, "discard");
    assert.equal(decision.status, 409);
    assert.equal((await decision.json()).error, "not discarded: the capture failed or was incomplete");
    const reset = await call(OWNER, "PATCH", item, { needsContent: true });
    assert.equal((await reset.json()).link.readerStatus, null);
  });
}

test("a failed retry cannot replace partial before the owner requests a reread", async () => {
  const id = await save("http://127.0.0.1/partial-retry");
  const item = `/api/links/${id}`;
  for (const status of ["partial", "login"]) {
    assert.equal((await call(READER, "POST", item + "/reader", { status })).status, 200);
  }
  const { link } = await (await call(OWNER, "GET", item)).json();
  assert.equal(link.readerStatus.status, "partial");
});

test("longer text clears login and other failed capture statuses", async () => {
  for (const status of ["login", "verification", "no-text", "error"]) {
    const url = `http://127.0.0.1/failure-${status}`;
    const id = await save(url, "short");
    await call(READER, "POST", `/api/links/${id}/reader`, { status });
    const { link } = await (await call(OWNER, "POST", "/api/links", { url, content: savedText })).json();
    assert.equal(link.readerStatus, null);
    assert.equal(link.needsContent, false);
  }
});

test("the Brain cannot keep a discard suggestion or undo", async () => {
  const id = await save("https://example.com/auto-1");
  await readDiscard(id);
  assert.equal((await cdec(id, "keep")).status, 409);
  assert.equal((await cdec(id, "")).status, 403);
  assert.equal((await cdec(id, "maybe")).status, 400);
  assert.equal((await call(ATLAS, "POST", `/api/links/${id}/brain/decision`, { decision: "discard" })).status, 403);
  assert.equal((await (await call(OWNER, "GET", `/api/links/${id}`)).json()).link.status, "unread");
});

test("the Brain discard is refused (409) on stale text, other suggestions, other bases and untouched-by-owner gates", async () => {
  const stale = await save("https://example.com/auto-2");
  await readDiscard(stale, { textHash: "0000000000000000" });
  assert.equal((await cdec(stale, "discard")).status, 409);
  const keepSug = await save("https://example.com/auto-3");
  await readDiscard(keepSug, { suggestion: "keep" });
  assert.equal((await cdec(keepSug, "discard")).status, 409);
  const title = await save("https://example.com/auto-4");
  await readDiscard(title, { basis: "title" });
  assert.equal((await cdec(title, "discard")).status, 409);
  const unread = await save("https://example.com/auto-5");
  assert.equal((await cdec(unread, "discard")).status, 409);
  const noted = await save("https://example.com/auto-6");
  await readDiscard(noted);
  await call(OWNER, "PATCH", `/api/links/${noted}`, { note: "mine" });
  assert.equal((await cdec(noted, "discard")).status, 409);
  const staged = await save("https://example.com/auto-7");
  await readDiscard(staged);
  await call(OWNER, "PATCH", `/api/links/${staged}`, { stage: "acting" });
  assert.equal((await cdec(staged, "discard")).status, 409);
  // The page fetch skips loopback, so background enrichment finishes before the owner's patch.
  const needs = await save("http://127.0.0.1/auto-8");
  await readDiscard(needs);
  const patched = await (await call(OWNER, "PATCH", `/api/links/${needs}`, { needsContent: true })).json();
  assert.equal(patched.link.needsContent, true);
  assert.equal((await cdec(needs, "discard")).status, 409);
  const decided = await save("https://example.com/auto-9");
  await readDiscard(decided);
  await call(OWNER, "POST", `/api/links/${decided}/brain/decision`, { decision: "keep" });
  assert.equal((await cdec(decided, "discard")).status, 409);
});

test("sonnet+source qualifies: archived, decidedBy brain, listed, and the owner can undo", async () => {
  const id = await save("https://example.com/auto-ok");
  await readDiscard(id);
  let q = await (await call(BRAIN, "GET", "/api/brain/queue?limit=200")).json();
  assert.ok(q.toDiscard.some((i) => i.id === id));
  const r = await (await cdec(id, "discard")).json();
  assert.equal(r.link.status, "archived");
  assert.equal(r.brain.decision, "discard");
  assert.equal(r.brain.decidedBy, "brain");
  assert.equal(r.brain.archivedByDiscard, true);
  q = await (await call(BRAIN, "GET", "/api/brain/queue?limit=200")).json();
  assert.ok(!q.toDiscard.some((i) => i.id === id));
  assert.equal((await cdec(id, "discard")).status, 409, "already decided");
  const list = await (await call(OWNER, "GET", "/api/links?brain=autodiscarded&status=archived")).json();
  assert.ok(list.links.some((l) => l.id === id));
  // a new reading keeps who decided
  const again = await (await call(BRAIN, "PUT", `/api/links/${id}/brain`, reading({ suggestion: "discard" }))).json();
  assert.equal(again.brain.decidedBy, "brain");
  const u = await (await call(OWNER, "POST", `/api/links/${id}/brain/decision`, { decision: "" })).json();
  assert.equal(u.link.status, "unread");
  assert.equal(u.brain?.decision, undefined);
  assert.equal(u.brain?.decidedBy, undefined);
  const after = await (await call(OWNER, "GET", "/api/links?brain=autodiscarded&status=archived")).json();
  assert.ok(!after.links.some((l) => l.id === id));
});

test("owner decisions are tagged owner and are not in the auto-discarded list", async () => {
  const id = await save("https://example.com/auto-owner");
  const d = await (await call(OWNER, "POST", `/api/links/${id}/brain/decision`, { decision: "discard" })).json();
  assert.equal(d.brain.decidedBy, "owner");
  const list = await (await call(OWNER, "GET", "/api/links?brain=autodiscarded")).json();
  assert.ok(!list.links.some((l) => l.id === id));
});

test("toDiscard: only qualifying items, limited", async () => {
  const store = await new Store(path.join(dir, "todiscard.json")).load();
  const th = textHash("t");
  const b = (over = {}) => ({ reading: "r", suggestion: "discard", basis: "text", model: "sonnet+source", textHash: th, ...over });
  const mk = (id, extra = {}) => ({ id, url: `https://e.com/${id}`, title: id, createdAt: "2026-01-01", content: "t", brain: b(), ...extra });
  store.links = [mk("ok1"), mk("ok2"), mk("manual", { classifiedBy: "manual" }), mk("locked", { locked: true }), mk("deep", { deep: { plan: 1 } }),
    mk("note", { note: "n" }), mk("audio", { content: "t [áudio não transcrito: x]", brain: b({ textHash: textHash("t [áudio não transcrito: x]") }) }),
    mk("needs", { needsContent: true }), mk("pageonly", { content: "", pageText: "t" }), mk("summary", { brain: b({ basis: "summary" }) }), mk("decided", { brain: b({ decision: "keep" }) }),
    mk("no-source", { brain: b({ model: "sonnet" }) }), mk("partial", { readerStatus: { status: "partial" } })];
  assert.deepEqual(brainQueue(store).toDiscard.map((i) => i.id).sort(), ["ok1", "ok2", "pageonly"]);
  assert.equal(brainQueue(store, 1).toDiscard.length, 1);
});

test("one POST persists the caption and partial together and blocks discard", async () => {
  for (const [mode, key] of [["longer", READER], ["same", READER], ["new", OWNER]]) {
    const url = "http://127.0.0.1/carousel-" + mode;
    if (mode !== "new") {
      const id = await save(url, mode === "same" ? savedText : "short");
      await call(OWNER, "PATCH", `/api/links/${id}`, { needsContent: true });
    }
    const res = await call(key, "POST", "/api/links", { url, content: savedText, captureStatus: "partial" });
    assert.equal(res.status, mode === "new" ? 201 : 200);
    const { link: { id } } = await res.json();
    const disk = await new Store(path.join(dir, "links.json")).load();
    const item = disk.get(id);
    assert.equal(item.content, savedText);
    assert.equal(item.needsContent, false);
    assert.equal(item.readerStatus?.status, "partial");
    assert.ok(Date.parse(item.readerStatus.at));
    await readDiscard(id);
    assert.equal((await cdec(id, "discard")).status, 409);
  }
});

test("captureStatus only accepts partial from the owner or reader", async () => {
  const url = "http://127.0.0.1/invalid-capture";
  const id = await save(url);
  const statuses = [];
  for (const key of [ATLAS, BRAIN, EMAIL, OWNER, READER]) {
    const captureStatus = key === OWNER ? null : key === READER ? "login" : "partial";
    statuses.push((await call(key, "POST", "/api/links", { url, content: savedText, source: "reader", captureStatus })).status);
  }
  assert.deepEqual(statuses, [403, 403, 403, 400, 400]);
  assert.equal((await (await call(OWNER, "GET", `/api/links/${id}`)).json()).link.readerStatus, null);
});

test("only the owner can accept a partial capture in one PATCH and restore triage", async () => {
  const id = await save("http://127.0.0.1/accept");
  const item = `/api/links/${id}`;
  await call(OWNER, "PATCH", item, { needsContent: true });
  await call(READER, "POST", item + "/reader", { status: "partial" });
  await readDiscard(id);
  const accept = { acceptCapture: true };
  for (const key of [READER, EMAIL, BRAIN, ATLAS]) {
    assert.equal((await call(key, "PATCH", item, accept)).status, 403);
  }
  assert.equal((await call(OWNER, "PATCH", item, { ...accept, needsContent: true })).status, 400);
  assert.equal((await call(OWNER, "PATCH", item, { acceptCapture: false })).status, 400);
  assert.equal((await cdec(id, "discard")).status, 409);
  assert.equal((await call(OWNER, "PATCH", item, accept)).status, 200);
  const disk = await new Store(path.join(dir, "links.json")).load();
  assert.equal(disk.get(id).readerStatus, null);
  assert.equal(disk.get(id).needsContent, false);
  assert.equal((await call(OWNER, "PATCH", item, accept)).status, 409);
  assert.equal((await cdec(id, "discard")).status, 200);
});

test("reread keeps discard blocked after clearing partial", async () => {
  const id = await save("http://127.0.0.1/reread");
  const item = `/api/links/${id}`;
  await call(READER, "POST", item + "/reader", { status: "partial" });
  await readDiscard(id);
  const { link } = await (await call(OWNER, "PATCH", item, { needsContent: true })).json();
  assert.equal(link.readerStatus, null);
  assert.equal(link.needsContent, true);
  const res = await cdec(id, "discard");
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, "not discarded: the item still has no text");
});

test("the owner reread timestamp survives reload and appears in GET links", async () => {
  const id = await save("http://127.0.0.1/owner-reread");
  const item = `/api/links/${id}`;
  const start = Date.now();
  const { link } = await (await call(OWNER, "PATCH", item, { needsContent: true })).json();
  assert.ok(Date.parse(link.rereadRequestedAt) >= start);
  const disk = await new Store(path.join(dir, "links.json")).load();
  assert.equal(disk.get(id).rereadRequestedAt, link.rereadRequestedAt);
  const { links } = await (await call(READER, "GET", "/api/links?needsContent=1&readerQueue=1")).json();
  assert.equal(links.find((l) => l.id === id).rereadRequestedAt, link.rereadRequestedAt);
});

test("the reader queue includes every requested reread ahead of 30 ordinary unread items", async () => {
  const request = async (name, status, reread) => {
    const id = await save("http://127.0.0.1/queue-" + name, "short");
    await call(OWNER, "PATCH", `/api/links/${id}`, { status, ...(reread && { needsContent: true }) });
    return id;
  };
  const archived = await request("archived", "archived", true);
  const read = await request("read", "read", true);
  for (let i = 0; i < 31; i++) await request("requested-" + i, "unread", true);
  for (let i = 0; i < 32; i++) await save("http://127.0.0.1/queue-ordinary-" + i, "short");
  const ordinaryRead = await request("excluded", "read", false);
  const query = "/api/links?needsContent=1&status=unread&limit=30";
  const { links } = await (await call(READER, "GET", query + "&readerQueue=1")).json();
  const ids = links.map((l) => l.id);
  assert.ok(ids.includes(read) && ids.includes(archived));
  assert.ok(!ids.includes(ordinaryRead));
  assert.equal(new Set(ids).size, ids.length);
  const normal = links.filter((l) => !l.rereadRequestedAt);
  assert.equal(normal.length, 30);
  assert.ok(normal.every((l) => l.status === "unread" && l.needsContent));
  assert.ok(ids.indexOf(archived) < ids.indexOf(normal[0].id));
  const queueOnly = await (await call(READER, "GET", "/api/links?readerQueue=1")).json();
  assert.deepEqual(queueOnly.links.map((l) => l.id), ids);
  assert.equal((await call(READER, "GET", query)).status, 403);
  const regular = await (await call(ATLAS, "GET", query)).json();
  assert.equal(regular.links.length, 30);
  assert.ok(regular.links.every((l) => l.status === "unread"));
});

test("a sufficient reader retry finishes without shrinking the text or reopening the archive", async () => {
  for (const length of [400, savedText.length, 500]) {
    const url = "http://127.0.0.1/retry-" + length;
    const id = await save(url);
    const item = `/api/links/${id}`;
    await call(OWNER, "PATCH", item, { status: "archived", needsContent: true });
    await call(READER, "POST", item + "/reader", { status: "login" });
    const submit = async (content) => (await (await call(READER, "POST", "/api/links", { url, content })).json()).link;
    assert.equal((await submit("y".repeat(399))).needsContent, true);
    const content = "y".repeat(length);
    const result = await submit(content);
    assert.equal(result.needsContent, false);
    assert.equal(result.status, "archived");
    assert.equal(result.readerStatus, null);
    const disk = await new Store(path.join(dir, "links.json")).load();
    assert.equal(disk.get(id).content, length > savedText.length ? content : savedText);
  }
});

test("closing a reread clears its timestamp, so the reader queue does not keep it forever", async () => {
  const url = "http://127.0.0.1/reread-closes";
  const id = await save(url);
  const item = `/api/links/${id}`;
  await call(OWNER, "PATCH", item, { needsContent: true });
  const link = (await (await call(READER, "POST", "/api/links", { url, content: "z".repeat(600) })).json()).link;
  assert.equal(link.needsContent, false);
  assert.equal(link.rereadRequestedAt ?? null, null);
  const other = await save("http://127.0.0.1/reread-owner-closes");
  await call(OWNER, "PATCH", `/api/links/${other}`, { needsContent: true });
  await call(OWNER, "PATCH", `/api/links/${other}`, { needsContent: false });
  const third = await save("http://127.0.0.1/reread-accept-closes");
  await call(OWNER, "PATCH", `/api/links/${third}`, { needsContent: true });
  await call(READER, "POST", `/api/links/${third}/reader`, { status: "partial" });
  assert.equal((await call(OWNER, "PATCH", `/api/links/${third}`, { acceptCapture: true })).status, 200);
  const disk = await new Store(path.join(dir, "links.json")).load();
  for (const x of [id, other, third]) assert.equal(disk.get(x).rereadRequestedAt ?? null, null);
});

test("the owner can accept the saved text when a reread is stuck, but not an item without text or reread", async () => {
  const id = await save("http://127.0.0.1/reread-stuck");
  const item = `/api/links/${id}`;
  await call(OWNER, "PATCH", item, { needsContent: true });
  await call(READER, "POST", item + "/reader", { status: "login" });
  assert.equal((await cdec(id, "discard")).status, 409);
  for (const key of [READER, EMAIL, BRAIN, ATLAS]) assert.equal((await call(key, "PATCH", item, { acceptCapture: true })).status, 403);
  assert.equal((await call(OWNER, "PATCH", item, { acceptCapture: true })).status, 200);
  const disk = await new Store(path.join(dir, "links.json")).load();
  assert.equal(disk.get(id).readerStatus, null);
  assert.equal(disk.get(id).needsContent, false);
  assert.equal(disk.get(id).rereadRequestedAt ?? null, null);
  assert.equal((await call(OWNER, "PATCH", item, { acceptCapture: true })).status, 409);
  const plain = await save("http://127.0.0.1/no-reread");
  await call(READER, "POST", `/api/links/${plain}/reader`, { status: "login" });
  assert.equal((await call(OWNER, "PATCH", `/api/links/${plain}`, { acceptCapture: true })).status, 409);
  const short = await save("http://127.0.0.1/reread-short", "short caption");
  await call(OWNER, "PATCH", `/api/links/${short}`, { needsContent: true });
  await call(READER, "POST", `/api/links/${short}/reader`, { status: "login" });
  assert.equal((await call(OWNER, "PATCH", `/api/links/${short}`, { acceptCapture: true })).status, 200);
  const empty = await save("http://127.0.0.1/reread-empty", "");
  await call(OWNER, "PATCH", `/api/links/${empty}`, { needsContent: true });
  assert.equal((await call(OWNER, "PATCH", `/api/links/${empty}`, { acceptCapture: true })).status, 409);
});

test("background page reads cannot cancel an explicit pending reread", async () => {
  const store = await new Store(path.join(dir, "pending.json")).load();
  const pipeline = createPipeline(store, { fetchPage: async () => ({ text: savedText }) });
  const link = await store.add({ url: "http://127.0.0.1/pending" });
  await store.update(link.id, { needsContent: true, rereadRequestedAt: new Date().toISOString() });
  await pipeline.enrich(link.id);
  assert.equal(link.needsContent, true);
  await pipeline.refreshPageText(link.id);
  assert.equal(link.needsContent, true);
});

test("OpenAPI describes restricted capture, reread and repeated completions", async () => {
  const spec = await (await fetch(base + "/openapi.json")).json();
  const body = (operation) => operation.requestBody.content["application/json"].schema.properties;
  const links = spec.paths["/api/links"];
  assert.deepEqual(body(links.post).captureStatus.enum, ["partial"]);
  assert.ok(links.post.responses[403]);
  const patch = spec.paths["/api/links/{id}"].patch;
  assert.equal(body(patch).acceptCapture.const, true);
  assert.equal(body(patch).needsContent.type, "boolean");
  assert.ok(patch.responses[403]);
  assert.equal(spec.components.schemas.Link.properties.rereadRequestedAt.format, "date-time");
  assert.ok(links.get.parameters.some((p) => p.name === "readerQueue"));
  assert.ok(spec.paths["/api/links/{id}/reader"].post.responses[403]);
  const completion = spec.paths["/api/links/{id}/actions/{action_id}"].post;
  const fields = completion.responses[200].content["application/json"].schema.properties;
  assert.equal(fields.unchanged.type, "boolean");
  assert.deepEqual(fields.current.enum, ["done", "declined"]);
  for (const word of ["brain", "readerQueue=1", "POST /api/email", "GET /api/brain/nudges", "owner", "403", "MCP"]) assert.ok(spec.info.description.includes(word));
});

const queue = async () => (await call(BRAIN, "GET", "/api/brain/queue?limit=50")).json();
const ownerDecision = (id, decision) => call(OWNER, "POST", `/api/links/${id}/brain/decision`, { decision });
const readKeep = async (id, over = {}) => (await call(BRAIN, "PUT", "/api/links/" + id + "/brain",
  reading({ model: "sonnet+source", front: "fleet-tracker", textHash: hashOf(savedText), ...over }))).json();

for (const [decision, list, read] of [["discard", "toDiscard", readDiscard], ["keep", "toKeep", readKeep]]) {
  test("owner undo sticks after automatic " + decision, async () => {
    const id = await save("http://127.0.0.1/undo-" + decision);
    await read(id);
    assert.ok((await queue())[list].some((i) => i.id === id));
    const result = await cdec(id, decision);
    assert.equal(result.status, 200);
    assert.equal((await result.json()).brain.decidedBy, "brain");
    const undo = await (await ownerDecision(id, "")).json();
    assert.ok(!(await queue())[list].some((i) => i.id === id));
    assert.ok(Date.parse(undo.brain.autoUndoneAt));
    await read(id);
    const retry = await cdec(id, decision);
    assert.equal(retry.status, 409);
    assert.match((await retry.json()).error, /you undid an automatic decision/);
  });
}

test("automatic keep requires a current, complete, sourced reading with a valid front", async () => {
  const id = await save("http://127.0.0.1/keep-gates");
  const item = "/api/links/" + id;
  const blocked = async () => {
    assert.ok(!(await queue()).toKeep.some((i) => i.id === id));
    const r = await cdec(id, "keep");
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /^not kept: /);
  };
  for (const front of [undefined, "", "Bad", "-x", "x/y", ["x"], "x".repeat(61)]) {
    assert.equal((await readKeep(id, { front })).brain.front, "");
    await blocked();
  }
  for (const over of [{ model: "sonnet" }, { model: "sonnet+source-x" }, { basis: "summary" }, { textHash: "abcd" }]) {
    await readKeep(id, over);
    await blocked();
  }
  await readKeep(id);
  await call(OWNER, "PATCH", item, { needsContent: true });
  await blocked();
  await call(OWNER, "PATCH", item, { needsContent: false });
  for (const status of ["login", "verification", "error", "no-text", "partial"]) {
    assert.equal((await call(READER, "POST", item + "/reader", { status })).status, 200);
    await blocked();
  }
  const accepted = await (await call(OWNER, "PATCH", item, { acceptCapture: true })).json();
  await blocked();
  assert.ok(Date.parse(accepted.link.captureAcceptedAt));
  await readDiscard(id);
  assert.equal((await cdec(id, "discard")).status, 200);
});

test("toKeep ranks by project, allows owner work and excludes missing audio", () => {
  const mk = (id, score, content = savedText) => ({ id, content, analysis: { projects: [{ score }] },
    locked: true, note: "note", stage: "acting", deep: {}, actions: [{}], classifiedBy: "manual",
    brain: reading({ textHash: hashOf(content), front: "x", model: "sonnet+source" }) });
  const links = [mk("low", 10), mk("high", 90), mk("audio", 99, savedText + " [áudio não transcrito]")];
  assert.deepEqual(brainQueue({ links }).toKeep.map((i) => i.id), ["high", "low"]);
  assert.equal(brainQueue({ links }, 1).toKeep.length, 1);
});

for (const decision of ["", "discard"]) {
  test("reversing a filed automatic keep queues removal until acknowledged: " + (decision || "undo"), async () => {
    const id = await save("http://127.0.0.1/unfile-" + decision);
    const route = "/api/links/" + id + "/brain/";
    const path = "conhecimento/" + id.slice(0, 8) + "-teste.md";
    await readKeep(id);
    assert.equal((await cdec(id, "keep")).status, 200);
    assert.equal((await call(BRAIN, "POST", route + "filed", { path })).status, 200);
    const { brain } = await (await ownerDecision(id, decision)).json();
    assert.equal(brain.unfilePath, path);
    assert.ok(brain.autoUndoneAt);
    assert.equal(brain.filedAt, undefined);
    assert.equal(brain.filedPath, undefined);
    await ownerDecision(id, "keep");
    await readKeep(id);
    const q = await queue();
    assert.equal(q.toUnfile.find((i) => i.id === id).brain.unfilePath, path);
    assert.equal(q.toFile.find((i) => i.id === id).brain.decidedBy, "owner");
    for (const key of [READER, EMAIL, ATLAS]) assert.equal((await call(key, "POST", route + "unfiled", {})).status, 403);
    for (const key of [BRAIN, OWNER]) assert.equal((await call(key, "POST", route + "unfiled", {})).status, 200);
    assert.ok(!(await queue()).toUnfile.some((i) => i.id === id));
  });
}

test("autokept lists only automatic keeps from the last seven days", async () => {
  const store = new Store(path.join(dir, "autokept.json"));
  const make = (id, days, decidedBy = "brain", decision = "keep") =>
    ({ id, brain: { decision, decidedBy, decidedAt: new Date(Date.now() - days * 86400000).toISOString() } });
  store.links = [make("recent", 6.99), make("expired", 7.01), make("owner", 1, "owner"),
    make("discard", 1, "brain", "discard"), make("future", -1), { id: "none" }];
  assert.deepEqual(store.query({ brain: "autokept" }).map((i) => i.id), ["recent"]);
  const id = await save("http://127.0.0.1/kept-list");
  await readKeep(id);
  await cdec(id, "keep");
  const list = await (await call(OWNER, "GET", "/api/links?limit=500&brain=autokept")).json();
  assert.deepEqual(list.links.map((i) => i.id), [id]);
  assert.equal(list.links[0].brain.front, "fleet-tracker");
});

test("OpenAPI exposes the triage queue, automatic keep filter and filing acknowledgements", async () => {
  const spec = await (await fetch(base + "/openapi.json")).json();
  const fields = spec.components.schemas.Link.properties;
  assert.equal(fields.captureAcceptedAt.format, "date-time");
  for (const key of ["front", "autoUndoneAt", "unfilePath"]) assert.ok(fields.brain.properties[key]);
  const paths = spec.paths;
  assert.ok(paths["/api/links"].get.parameters.find((p) => p.name === "brain").schema.enum.includes("autokept"));
  const lists = paths["/api/brain/queue"].get.responses[200].content["application/json"].schema.properties;
  assert.ok(lists.toKeep && lists.toUnfile && lists.toNudge);
  assert.equal(paths["/api/brain/nudges"].get.parameters[0].schema.maximum, 30);
  assert.ok(paths["/api/links/{id}/brain/nudged"].post.responses[409]);
  for (const key of ["nudgedAt", "nudgeDay", "nudgeChannel", "whatsappAt"]) assert.ok(fields.brain.properties[key]);
  assert.ok(paths["/api/links/{id}/brain"].put.requestBody.content["application/json"].schema.properties.front);
  assert.ok(paths["/api/links/{id}/brain/decision"].post.responses[409]);
  for (const key of ["filed", "unfiled"]) assert.ok(paths["/api/links/{id}/brain/" + key].post.responses[403]);
});

test("an undo between writing an automatic note and acknowledging it still queues its removal", async () => {
  const id = await save("http://127.0.0.1/undo-in-flight");
  await readKeep(id);
  await cdec(id, "keep");
  assert.ok((await queue()).toFile.some((i) => i.id === id));
  await ownerDecision(id, "");
  const path = "conhecimento/late.md";
  const r = await call(BRAIN, "POST", "/api/links/" + id + "/brain/filed", { path });
  assert.equal(r.status, 200);
  assert.equal((await queue()).toUnfile.find((i) => i.id === id)?.brain.unfilePath, path);
  assert.equal((await r.json()).brain.filedAt, undefined);
});

test("undoing an automatic keep whose note was never acknowledged still queues a removal", async () => {
  const id = await save("http://127.0.0.1/undo-unacknowledged");
  await readKeep(id);
  assert.equal((await cdec(id, "keep")).status, 200);
  await ownerDecision(id, "");
  const pending = (await queue()).toUnfile.find((i) => i.id === id);
  assert.equal(pending?.brain.unfilePending, true);
  assert.equal(pending.brain.unfilePath, undefined);
  assert.equal((await call(BRAIN, "POST", "/api/links/" + id + "/brain/unfiled", {})).status, 200);
  assert.ok(!(await queue()).toUnfile.some((i) => i.id === id));
});

test("undoing the owner's own keep also stops automatic keep", async () => {
  const id = await save("http://127.0.0.1/undo-own-keep");
  await readKeep(id);
  await ownerDecision(id, "keep");
  await ownerDecision(id, "");
  assert.ok(!(await queue()).toKeep.some((i) => i.id === id));
  assert.equal((await cdec(id, "keep")).status, 409);
});

function candidate(id, brain = {}, score = 0) {
  return { id, title: id, url: "https://example.org/" + id, content: savedText, analysis: { projects: [{ score }] },
    brain: reading({ textHash: textHash(savedText), front: "x", model: "sonnet+source", ...brain }) };
}
const automatic = { decision: "keep", decidedBy: "brain" };

test("toNudge prioritizes filed automatic keeps, then score, and requires a fresh complete reading", () => {
  const audio = savedText + " [áudio não transcrito]";
  const links = [candidate("low", {}, 2), candidate("filed", { ...automatic, filedAt: "today" }, 1),
    candidate("high", automatic, 9), candidate("owner", { decision: "keep", decidedBy: "owner" }),
    ...[{ decision: "discard", decidedBy: "brain" }, { autoUndoneAt: "today" },
      { front: "" }, { suggestion: "discard" }, { model: "other" }, { basis: "summary" }, { textHash: "old" }]
      .map((b) => candidate("blocked", b)),
    candidate("already-nudged", { nudgedAt: "today" }),
    ...["partial", "login", "verification", "error", "no-text"].map(status => ({ ...candidate(status), readerStatus: { status } })),
    { ...candidate("accepted"), captureAcceptedAt: "today" }, { ...candidate("missing"), needsContent: true },
    { ...candidate("audio", { textHash: textHash(audio) }), content: audio }];
  const q = brainQueue({ links });
  assert.deepEqual(q.toNudge.map(i => i.id), ["filed", "high", "low"]);
  assert.deepEqual(brainQueue({ links }, 1).toNudge.map(i => i.id), ["filed"]);
  assert.deepEqual(q.toKeep.map(i => i.id), ["low", "already-nudged"]);
});

const sp = (time, day = "20") => new Date(`2026-12-${day}T${time}-03:00`);
const cardAt = (store, id, time = "12:00:00", day) => markNudged(store, id, { channel: "card" }, sp(time, day));

test("card rechecks eligibility and uses the local 09:00–20:00 window", async () => {
  const store = new Store(path.join(dir, "window.json"));
  store.links = [candidate("a"), candidate("b"), candidate("c")];
  assert.equal((await cardAt(store, "a", "08:59:59")).status, 409);
  const r = await cardAt(store, "a", "09:00:00");
  assert.equal(r.status, 200);
  assert.equal(r.brain.nudgedAt, "2026-12-20T12:00:00.000Z");
  assert.equal(r.brain.nudgeDay, "2026-12-20");
  assert.equal(r.brain.nudgeChannel, "card");
  assert.equal((await cardAt(store, "a")).status, 409);
  assert.equal((await cardAt(store, "b", "19:59:59")).status, 200);
  assert.equal((await cardAt(store, "c", "20:00:00")).status, 409);
  store.get("c").content += "changed";
  assert.match((await cardAt(store, "c")).error, /text changed/);
  assert.deepEqual(brainQueue(store).toNudge, []);
});

test("three recommendations survive reload and the UTC date change, then reset on the next local day", async () => {
  const store = new Store(path.join(dir, "limit.json"));
  store.links = ["a", "b", "c", "d"].map(id => candidate(id, automatic));
  for (const id of ["a", "b", "c"]) assert.equal((await cardAt(store, id)).status, 200);
  const loaded = await new Store(store.file).load();
  for (const [id, decision] of [["a", ""], ["b", "discard"]]) {
    const { brain } = await decide(loaded, id, { decision });
    assert.ok(brain.autoUndoneAt && brain.nudgedAt);
  }
  assert.deepEqual(brainQueue(loaded).toNudge.map(i => i.id), ["d"]);
  for (const time of ["16:00:00", "21:30:00"]) {
    const r = await cardAt(loaded, "d", time);
    assert.equal(r.status, 409);
    assert.equal(r.error, "daily limit reached");
  }
  assert.equal((await cardAt(loaded, "d", "09:00:00", "21")).status, 200);
});

test("WhatsApp only promotes today's card once and spends no extra slot", async () => {
  const store = new Store(path.join(dir, "promote.json"));
  store.links = ["a", "b", "c"].map(id => candidate(id));
  const promote = (id, day) => markNudged(store, id, { channel: "whatsapp" }, sp("13:00:00", day));
  assert.equal((await promote("a")).status, 409);
  const card = await cardAt(store, "a");
  const promoted = await promote("a");
  assert.equal(promoted.status, 200);
  assert.equal(promoted.brain.nudgedAt, card.brain.nudgedAt);
  assert.equal(promoted.brain.nudgeChannel, "whatsapp");
  assert.equal(promoted.brain.whatsappAt, sp("13:00:00").toISOString());
  const again = await markNudged(store, "a", { channel: "whatsapp" }, sp("14:00:00"));
  assert.equal(again.status, 200);
  assert.equal(again.unchanged, true);
  assert.deepEqual(again.brain, promoted.brain);
  for (const id of ["b", "c"]) assert.equal((await cardAt(store, id)).status, 200);
  assert.equal((await promote("b")).status, 200);
  assert.equal((await promote("c", "21")).status, 409);
});

async function testDevice() {
  const password = "password for nudge tests";
  await call(OWNER, "PUT", "/api/password", { password });
  const response = await call(OWNER, "POST", "/api/device-token", { password });
  assert.equal(response.status, 201);
  return (await response.json()).token;
}

test("only owner and brain can mark recommendations over HTTP", async () => {
  const id = await save("http://127.0.0.1/nudge");
  const post = (key, channel) => call(key, "POST", "/api/links/" + id + "/brain/nudged", { channel });
  for (const key of [READER, EMAIL, await testDevice(), ATLAS, CLAUDE]) assert.equal((await post(key, "card")).status, 403);
  for (const key of [OWNER, BRAIN]) {
    assert.equal((await post(key, "other")).status, 400);
    assert.equal((await post(key, "whatsapp")).status, 409);
    const r = await post(key, "card");
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /reading/);
  }
});

test("recent recommendations expose only card fields, latest first, for up to 30 days", () => {
  const now = sp("12:00:00");
  const make = (days) => candidate(String(days), { nudgedAt: new Date(+now - days * 86400000).toISOString(), nudgeChannel: "card" });
  const store = { links: [make(7.1), make(6.9), make(30.1), make(29.9), { ...make(0), url: "print:local" }, make(-1), candidate("no")] };
  const recent = days => recentNudges(store, days, now);
  assert.deepEqual(recent(null).map(n => n.id), ["0", "6.9"]);
  assert.deepEqual(recent("100").map(n => n.id), ["0", "6.9", "7.1", "29.9"]);
  assert.equal(recent(7)[1].url, "https://example.org/6.9");
  assert.deepEqual(recent("1"), [{ id: "0", title: "0", url: "", front: "x", reason: "why", keep: ["a"],
    nudgedAt: now.toISOString(), nudgeChannel: "card", decision: "", decidedBy: "", filedPath: "" }]);
});

test("owner, brain and atlas can read recommendations over HTTP", async () => {
  const get = key => call(key, "GET", "/api/brain/nudges?days=7");
  for (const key of [READER, EMAIL, await testDevice(), CLAUDE]) assert.equal((await get(key)).status, 403);
  for (const key of [OWNER, BRAIN, ATLAS]) {
    const r = await get(key);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { nudges: [] });
  }
});

test("an item the owner archived or closed in the plan is not recommended", async () => {
  const store = new Store(path.join(dir, "closed.json"));
  store.links = [{ ...candidate("archived", automatic), status: "archived" },
    { ...candidate("applied", automatic), stage: "applied" }, { ...candidate("dropped", automatic), stage: "dropped" },
    { ...candidate("acting", automatic), stage: "acting" }];
  assert.deepEqual(brainQueue(store).toNudge.map(i => i.id), ["acting"]);
  for (const id of ["archived", "applied", "dropped"]) assert.equal((await cardAt(store, id)).status, 409, id);
});

test("deleting a recommended item does not give back a slot of the day", async () => {
  const store = new Store(path.join(dir, "deleted.json"));
  store.links = ["a", "b", "c", "d"].map(id => candidate(id, automatic));
  for (const id of ["a", "b", "c"]) assert.equal((await cardAt(store, id)).status, 200);
  store.links = store.links.filter(l => l.id !== "a");
  await store.save();
  const loaded = await new Store(store.file).load();
  assert.match((await cardAt(loaded, "d")).error, /daily limit/);
  assert.equal((await cardAt(loaded, "d", "12:00:00", "21")).status, 200);
});
