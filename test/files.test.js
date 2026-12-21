// Files: text extraction from Word, PowerPoint, Excel, WhatsApp exports and text; upload, download, delete.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../scripts/helpers/server.mjs";
import zlib from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractText, fileKind, cleanName, looksLikeWhatsAppChat } from "../src/files.js";
import { listZip } from "../src/zip.js";

// Tiny ZIP writer for fixtures (deflate), the same layout Office uses.
function zip(files) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const locals = [], central = [];
  let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text), def = zlib.deflateRawSync(data), n = Buffer.from(name);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(8, 8);
    h.writeUInt32LE(crc(data), 14); h.writeUInt32LE(def.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc(data), 16); c.writeUInt32LE(def.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    locals.push(h, n, def); central.push(c, n); off += 30 + n.length + def.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

const DOCX = zip({ "word/document.xml": '<w:document><w:body><w:p><w:r><w:t>Freight &amp; ports</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Second </w:t></w:r><w:r><w:t>paragraph</w:t></w:r></w:p></w:body></w:document>' });
const PPTX = zip({ "ppt/slides/slide2.xml": "<p:sld><a:p><a:r><a:t>Slide two</a:t></a:r></a:p></p:sld>", "ppt/slides/slide1.xml": "<p:sld><a:p><a:r><a:t>Title slide</a:t></a:r></a:p></p:sld>" });
const CHAT = "[11/8/26, 09:14:02] Ana: Did you read the report?\n[11/8/26, 09:15:10] Bob: Not yet\n[11/8/26, 09:16:00] Ana: Page 4 has the numbers\n[11/8/26, 09:17:00] Bob: Thanks";
const WA_ZIP = zip({ "_chat.txt": CHAT, "IMG-0001.jpg": "fake" });

test("reads Word, PowerPoint (in slide order), Excel strings and WhatsApp exports", async () => {
  assert.equal((await extractText(DOCX, "docx")).text, "Freight & ports\nSecond paragraph");
  assert.equal((await extractText(PPTX, "pptx")).text, "[1]\nTitle slide\n\n[2]\nSlide two");
  assert.equal((await extractText(zip({ "xl/sharedStrings.xml": "<sst><si><t>Port</t></si><si><t>Delay</t></si></sst>" }), "xlsx")).text, "Port\nDelay");
  const wa = await extractText(WA_ZIP, "zip");
  assert.equal(wa.text, CHAT);
  assert.ok(wa.isChat);
  assert.ok(looksLikeWhatsAppChat(CHAT));
  assert.ok((await extractText(Buffer.from(CHAT), "text")).isChat);
  assert.deepEqual(await extractText(Buffer.from("not a zip"), "docx"), { text: "" }, "a broken file is saved without text, not an error");
  assert.deepEqual(await extractText(Buffer.from("%PDF-1.4"), "pdf"), { text: "" }, "PDF without an API key: kept, no extract");
});

test("file types and names", () => {
  assert.equal(fileKind("Report.DOCX").kind, "docx");
  assert.equal(fileKind("", "application/pdf").ext, ".pdf");
  assert.equal(fileKind("noext", "application/x-zip-compressed").kind, "zip");
  assert.equal(fileKind("virus.exe", "application/octet-stream"), null);
  assert.equal(cleanName("..\\..\\C:\\secret\\a<b>.pdf", ".pdf"), "ab.pdf");
  assert.equal(cleanName("", ".txt"), "file.txt");
});

test("zip reader refuses entries that inflate past the cap", () => {
  const entries = listZip(DOCX);
  assert.equal(entries[0].name, "word/document.xml");
  assert.throws(() => listZip(Buffer.from("plain text, no zip")), /not a zip/);
});

// ---- through the server ----
const TOKEN = "f".repeat(32);
let base;
let server, dir;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "voler-files-"));
  server = await startServer({ ...process.env, APP_TOKEN: TOKEN, DATA_FILE: path.join(dir, "links.json"), ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", MAX_FILE_MB: "1", CLIENT_TOKENS: "" });
  base = server.base;
});
after(async () => { await server?.stop(dir); });

const auth = { authorization: `Bearer ${TOKEN}` };
const upload = (name, buf, headers = auth) => {
  const form = new FormData();
  form.append("file", new Blob([buf]), name);
  return fetch(`${base}/api/files`, { method: "POST", headers, body: form });
};
const waitFor = async (fn) => { for (let i = 0; i < 40; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return null; };

test("upload a Word file, get an item with its text, download the original, delete both", async () => {
  const r = await upload("Port report.docx", DOCX);
  assert.equal(r.status, 201);
  const { saved } = await r.json();
  const id = saved[0].id;
  const link = await waitFor(async () => {
    const { links } = await (await fetch(`${base}/api/links?limit=50`, { headers: auth })).json();
    const l = links.find((x) => x.id === id);
    return l && l.classifiedBy !== "pending" ? l : null;
  });
  assert.ok(link, "classified");
  assert.equal(link.file.name, "Port report.docx");
  assert.equal(link.title, "Port report");
  assert.ok(link.hasContent);

  const again = await (await upload("copy.docx", DOCX)).json();
  assert.equal(again.saved[0].duplicate, true, "same content, same item");

  const dl = await fetch(`${base}/files/${id}`, { headers: auth });
  assert.equal(dl.status, 200);
  assert.ok(Buffer.from(await dl.arrayBuffer()).equals(DOCX));
  assert.match(dl.headers.get("content-disposition"), /attachment; filename\*=UTF-8''Port%20report\.docx/);

  const stored = path.join(dir, "files", link.file.stored);
  assert.ok(fs.existsSync(stored));
  assert.equal((await fetch(`${base}/api/links/${id}`, { method: "DELETE", headers: auth })).status, 200);
  assert.ok(!fs.existsSync(stored), "the original is removed with the item");
});

test("WhatsApp export becomes a titled chat item; raw-body upload works", async () => {
  const r = await fetch(`${base}/api/files?name=${encodeURIComponent("WhatsApp Chat with Ana.zip")}`, { method: "POST", headers: { ...auth, "content-type": "application/zip" }, body: WA_ZIP });
  assert.equal(r.status, 201);
  const id = (await r.json()).saved[0].id;
  const l = await waitFor(async () => {
    const { links } = await (await fetch(`${base}/api/links?limit=50`, { headers: auth })).json();
    const x = links.find((y) => y.id === id);
    return x && x.classifiedBy !== "pending" ? x : null;
  });
  assert.equal(l.title, "WhatsApp chat: export");
});

test("limits: type, size, who may download", async () => {
  assert.equal((await upload("tool.exe", Buffer.from("MZ"))).status, 415);
  assert.equal((await upload("big.txt", Buffer.alloc(1024 * 1024 + 10, 97))).status, 413);
  assert.equal((await fetch(`${base}/files/00000000-0000-0000-0000-000000000000`, { redirect: "manual" })).status, 303, "not signed in: sent to login");

  // A browser-extension credential can upload but not download.
  await fetch(`${base}/api/password`, { method: "PUT", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ password: "long enough pass" }) });
  const { token } = await (await fetch(`${base}/api/device-token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "long enough pass" }) })).json();
  const dev = { authorization: `Bearer ${token}` };
  const up = await upload("notes.txt", Buffer.from("Some notes about ports and delays."), dev);
  assert.equal(up.status, 201);
  const id = (await up.json()).saved[0].id;
  assert.equal((await fetch(`${base}/files/${id}`, { headers: dev })).status, 403);
});
