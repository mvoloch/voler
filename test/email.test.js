// Email to Voler: MIME parsing and what becomes an item.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEmail, decodeWords } from "../src/mime.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleEmail, envSenders, pendingEmails, resolvePending, setSenders } from "../src/email.js";

const b64 = (s) => Buffer.from(s).toString("base64").replace(/(.{76})/g, "$1\r\n");
function msg({ from = "Ana <ana@example.com>", subject = "Fwd: =?utf-8?B?" + Buffer.from("Relatório de portos").toString("base64") + "?=", auth = "", body = "", attachments = [] } = {}) {
  const L = [`From: ${from}`, "To: voler@example.com", `Subject: ${subject}`];
  if (auth) L.push(`Authentication-Results: mx.example.net; ${auth}`);
  L.push("MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="XX"', "");
  L.push("--XX", 'Content-Type: multipart/alternative; boundary="YY"', "");
  L.push("--YY", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", body);
  L.push("--YY", "Content-Type: text/html; charset=utf-8", "", "<p>html version</p>", "--YY--", "");
  for (const a of attachments) {
    L.push("--XX", `Content-Type: ${a.type}; name="${a.name}"`, `Content-Disposition: attachment; filename*=utf-8''${encodeURIComponent(a.name)}`, "Content-Transfer-Encoding: base64", "", b64(a.data));
  }
  L.push("--XX--", "");
  return L.join("\r\n");
}

test("parses headers, quoted-printable text, encoded subject and a UTF-8 attachment name", () => {
  const raw = msg({ body: "Ol=C3=A1, veja o relat=C3=B3rio.\r\n-- \r\nAna", attachments: [{ name: "Relatório.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data: "PK fake docx" }] });
  const m = parseEmail(Buffer.from(raw, "latin1"));
  assert.equal(m.from, "ana@example.com");
  assert.equal(m.subject, "Fwd: Relatório de portos");
  assert.match(m.text, /^Olá, veja o relatório\./);
  assert.equal(m.attachments.length, 1);
  assert.equal(m.attachments[0].name, "Relatório.docx");
  assert.equal(m.attachments[0].buffer.toString(), "PK fake docx");
  assert.equal(decodeWords("=?iso-8859-1?Q?Not=EDcias?="), "Notícias");
});

function fakePipeline() {
  const calls = [];
  let n = 0;
  return {
    calls,
    saveFile: async (f) => { calls.push(["file", f.name, f.buffer.toString("utf8").slice(0, 80)]); return { link: { id: `f${n++}` }, duplicate: false }; },
    saveLink: async (l) => { calls.push(["link", l.url, l.note]); return { link: { id: `l${n++}` }, duplicate: false }; },
  };
}
const allowed = envSenders("ana@example.com, other@example.com, not-an-address");

test("unknown senders are held, not read; DMARC failures are refused", async () => {
  assert.deepEqual(allowed, ["ana@example.com", "other@example.com"]);
  const p = fakePipeline();
  const r = await handleEmail(msg({ from: "x@evil.test", body: "https://a.com/1" }), { pipeline: p, allowed });
  assert.equal(r.status, 202);
  assert.equal(r.code, "pending");
  assert.equal((await handleEmail(msg({ auth: "spf=pass; dmarc=fail header.from=example.com", body: "https://a.com/1" }), { pipeline: p, allowed })).code, "dmarc");
  assert.equal(p.calls.length, 0, "nothing saved, nothing sent to Claude");
});

test("held mail: approve adds the sender and processes it; the queue is bounded per sender", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voler-mail-"));
  const store = { meta: {}, save: async () => {} };
  const p = fakePipeline();
  const opts = { pipeline: p, store, dir };
  for (let i = 0; i < 4; i++) await handleEmail(msg({ from: "Bob <bob@example.org>", body: `https://example.org/${i}` }), opts);
  assert.equal(pendingEmails(store).length, 3, "at most 3 held per unknown sender");
  await handleEmail(msg({ from: "spam@junk.test", body: "buy now" }), opts);
  assert.equal(pendingEmails(store).length, 4);
  assert.equal(p.calls.length, 0);

  const bob = pendingEmails(store).find((x) => x.from === "bob@example.org");
  await resolvePending(store, dir, bob.id, true, p);
  assert.deepEqual(store.meta.emailSenders, ["bob@example.org"]);
  assert.equal(p.calls.filter((c) => c[0] === "link").length, 3, "all of Bob's held messages are saved");
  assert.deepEqual(pendingEmails(store).map((x) => x.from), ["spam@junk.test"]);

  const spam = pendingEmails(store)[0];
  await resolvePending(store, dir, spam.id, false, p);
  assert.equal(pendingEmails(store).length, 0);
  assert.deepEqual(fs.readdirSync(path.join(dir, "pending-email")), [], "held files are deleted");

  await setSenders(store, ["Bob@Example.org", "bob@example.org", "nope"]);
  assert.deepEqual(store.meta.emailSenders, ["bob@example.org"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("attachments become files; a few links become links; the signature logo is ignored", async () => {
  const p = fakePipeline();
  const r = await handleEmail(msg({
    body: "Leia estes:\r\nhttps://example.com/a\r\nhttps://example.com/b\r\nhttps://list-manage.com/unsubscribe?x=1",
    attachments: [
      { name: "report.pdf", type: "application/pdf", data: "%PDF-1.4 fake" },
      { name: "logo.png", type: "image/png", data: "tiny" },
      { name: "virus.exe", type: "application/octet-stream", data: "MZ" },
    ],
  }), { pipeline: p, allowed });
  assert.equal(r.status, 201);
  assert.deepEqual(p.calls.map((c) => [c[0], c[1]]), [["file", "report.pdf"], ["link", "https://example.com/a"], ["link", "https://example.com/b"]]);
  assert.match(p.calls[1][2], /^Relatório de portos\nLeia estes:/, "the subject, without Fwd:, is the note");
  assert.deepEqual(r.skipped, ["virus.exe"]);
});

test("a newsletter (many links) or a plain message becomes one note with the text", async () => {
  const p = fakePipeline();
  const links = Array.from({ length: 8 }, (_, i) => `https://news.example.com/story-${i}`).join("\r\n");
  await handleEmail(msg({ body: `This week in logistics.\r\n${links}` }), { pipeline: p, allowed });
  assert.deepEqual(p.calls.map((c) => [c[0], c[1]]), [["file", "Relatório de portos.txt"]]);
  assert.match(p.calls[0][2], /^Relatório de portos\nFrom: Ana <ana@example.com>/);

  const q = fakePipeline();
  assert.equal((await handleEmail(msg({ body: "Lembrar de revisar o contrato." }), { pipeline: q, allowed })).status, 201);
  assert.equal(q.calls[0][0], "file");
});
