import { test } from "node:test";
import assert from "node:assert/strict";
import { captureRequest, missingPartial, looksBlocked, hasUnreadCarousel, pickOutbound, canVisit, countVisit, shouldTry, noteAttempt, cookieDomains, netscapeCookies, withTranscript } from "../extract.js";

test("detects login walls and verification screens", () => {
  assert.equal(looksBlocked("https://www.linkedin.com/authwall?trk=x", "text"), "login");
  assert.equal(looksBlocked("https://x.com/i/flow/login", ""), "login");
  assert.equal(looksBlocked("https://a.com/post", "Please verify you are human"), "verification");
  assert.equal(looksBlocked("https://a.com/post", "Sign in to continue"), "login");
  assert.equal(looksBlocked("https://a.com/post", "long text ".repeat(100)), "");
});

test("image and document carousels need observable evidence of more cards", () => {
  const instagram = "https://www.instagram.com/p/abc/";
  const linkedin = "https://www.linkedin.com/posts/example";
  const image = '<img src="card.jpg" alt="First card">';
  const document = '<iframe src="deck.html"></iframe>';
  const next = '<button aria-label="Próximo"></button>';
  const count = '<span aria-label="Page 1 of 6">1 / 6</span>';
  assert.equal(hasUnreadCarousel(instagram, image + next), true);
  assert.equal(hasUnreadCarousel(linkedin, document + count), true);
  assert.equal(hasUnreadCarousel(instagram, image + '<div aria-label="Next" role="button"></div>'), true);
  assert.equal(hasUnreadCarousel(instagram, image + '<p>Next week, see the other cards.</p>'), false);
  assert.equal(hasUnreadCarousel(linkedin, document + '<span aria-label="Page 1 of 1"></span>'), false);
  assert.equal(hasUnreadCarousel(instagram, '<button aria-label="Next"></button><p>A textual carousel</p>'), false);
  assert.equal(hasUnreadCarousel("https://example.com/p/abc/", image + next), false);
});

test("picks the article a post cites (LinkedIn short links redirect to it)", () => {
  const hrefs = ["https://www.linkedin.com/in/someone", "https://lnkd.in/abc", "https://blog.company.com/eta-ais"];
  assert.equal(pickOutbound("https://www.linkedin.com/posts/x", hrefs), "https://lnkd.in/abc");
  assert.equal(pickOutbound("https://www.linkedin.com/posts/x", hrefs.slice(2)), "https://blog.company.com/eta-ais");
  assert.equal(pickOutbound("https://www.linkedin.com/posts/x", ["https://www.linkedin.com/feed", "https://static.licdn.com/x"]), "");
});

test("daily cap per site", () => {
  const s = {};
  const now = Date.parse("2026-11-08T12:00:00Z");
  for (let i = 0; i < 3; i++) countVisit(s, "https://www.linkedin.com/a", now);
  assert.equal(canVisit(s, "https://linkedin.com/b", 3, now), false);
  assert.equal(canVisit(s, "https://x.com/b", 3, now), true);
  assert.equal(canVisit(s, "https://linkedin.com/b", 3, now + 86400000), true);
});

test("at most 3 tries, 6 hours apart", () => {
  const s = {};
  const t0 = Date.parse("2026-11-08T12:00:00Z");
  assert.equal(shouldTry(s, "a", t0), true);
  noteAttempt(s, "a", t0);
  assert.equal(shouldTry(s, "a", t0 + 3600000), false);
  noteAttempt(s, "a", t0 + 7 * 3600000);
  noteAttempt(s, "a", t0 + 14 * 3600000);
  assert.equal(shouldTry(s, "a", t0 + 30 * 3600000), false);
});

test("no daily cap when the limit is 0", () => {
  const s = {};
  for (let i = 0; i < 100; i++) countVisit(s, "https://www.linkedin.com/a");
  assert.equal(canVisit(s, "https://linkedin.com/b", 0), true);
  assert.equal(canVisit(s, "https://linkedin.com/b", 25), false);
});

test("cookies: only the page's site, in Netscape format", () => {
  assert.deepEqual(cookieDomains("https://www.instagram.com/reel/x/"), ["instagram.com"]);
  assert.deepEqual(cookieDomains("https://twitter.com/a/status/1"), ["x.com", "twitter.com"]);
  assert.deepEqual(cookieDomains("https://notinstagram.com/x"), []);
  const jar = [
    { name: "sessionid", value: "abc", domain: ".instagram.com", path: "/", expires: 1900000000.5, secure: true, httpOnly: true },
    { name: "tab", value: "a\tb\nc", domain: "www.instagram.com", path: "/", expires: -1, secure: false, httpOnly: false },
    { name: "li_at", value: "zzz", domain: ".linkedin.com", path: "/", expires: 1900000000, secure: true, httpOnly: false },
    { name: "evil", value: "1", domain: "fakeinstagram.com", path: "/", expires: -1 },
  ];
  const txt = netscapeCookies(jar, "https://www.instagram.com/reel/x/");
  const lines = txt.trim().split("\n");
  assert.equal(lines[0], "# Netscape HTTP Cookie File");
  assert.equal(lines.length, 3);
  assert.equal(lines[1], "#HttpOnly_.instagram.com\tTRUE\t/\tTRUE\t1900000000\tsessionid\tabc");
  assert.equal(lines[2], "www.instagram.com\tFALSE\t/\tFALSE\t0\ttab\tabc");
  assert.equal(netscapeCookies(jar, "https://example.com/x"), "");
});

test("transcript is appended, or the reason it is missing", () => {
  assert.equal(withTranscript("post", "hello"), "post\n\nAudio transcript:\nhello");
  assert.equal(withTranscript("post", "", "timeout"), "post\n\n[audio not transcribed: timeout]");
  assert.equal(withTranscript("post", ""), "post");
});

test("a long carousel caption and partial travel in one request", () => {
  const link = { id: "a", url: "https://example.org/a", title: "Post" };
  const content = "x".repeat(400);
  assert.deepEqual(captureRequest(link, content, 400, true), {
    path: "/api/links", body: { url: link.url, title: link.title, content, source: "reader", captureStatus: "partial" },
  });
});

test("short captures use the status route and ordinary text stays unmarked", () => {
  const link = { id: "a", url: "https://example.org/a", title: "Post" };
  const content = "x".repeat(410);
  const path = "/api/links/a/reader";
  assert.deepEqual(captureRequest(link, content, 399, true), { path, body: { status: "partial", content } });
  assert.deepEqual(captureRequest(link, content, 0, true), { path, body: { status: "partial", content: "" } });
  assert.deepEqual(captureRequest(link, content, 399, false), { path, body: { status: "no-text" } });
  assert.deepEqual(captureRequest(link, content, 400, false), {
    path: "/api/links", body: { url: link.url, title: link.title, content, source: "reader" },
  });
});

test("a newer reread resets both limits once and keeps the legacy reader.json shape", () => {
  const last = Date.parse("2026-11-08T12:00:00Z");
  const state = { attempts: { a: { count: 3, last } }, visits: { site: 2 } };
  const stamp = new Date(last + 1).toISOString();
  const now = last + 2;
  assert.equal(shouldTry(state, "a", now, new Date(last).toISOString()), false);
  assert.equal(shouldTry(state, "a", now, stamp), true);
  noteAttempt(state, "a", now, stamp);
  const disk = JSON.parse(JSON.stringify(state));
  assert.deepEqual(disk, { attempts: { a: { count: 1, last: now } }, visits: { site: 2 } });
  assert.equal(shouldTry(disk, "a", now + 1, stamp), false);
  const later = now + 7 * 3600000;
  assert.equal(shouldTry(disk, "a", later, stamp), true);
  noteAttempt(disk, "a", later, stamp);
  noteAttempt(disk, "a", later + 7 * 3600000, stamp);
  assert.equal(shouldTry(disk, "a", later + 14 * 3600000, stamp), false);
});

test("an old server that ignores captureStatus gets the partial mark in a second call", () => {
  const body = { url: "https://www.linkedin.com/posts/x", content: "c".repeat(500), source: "reader", captureStatus: "partial" };
  assert.equal(missingPartial("abc", body, { link: { readerStatus: { status: "partial" } } }), null);
  assert.deepEqual(missingPartial("abc", body, { link: { readerStatus: null } }), { path: "/api/links/abc/reader", body: { status: "partial" } });
  assert.deepEqual(missingPartial("abc", body, { link: {} }), { path: "/api/links/abc/reader", body: { status: "partial" } });
  assert.equal(missingPartial("abc", { ...body, captureStatus: undefined }, { link: {} }), null);
});
