// Mail forwarded to Voler (for example voler@yourdomain, routed by Cloudflare Email Routing).
// What becomes an item:
//   - each attachment Voler can read (PDF, Word, PowerPoint...) becomes a file item;
//   - up to MAX_LINKS links in the body become link items;
//   - a newsletter (many links) or a message without links becomes one note with the email's text.
// Senders: you keep the allowed list in the More tab (EMAIL_ALLOWED_FROM in .env adds fixed ones).
// Mail from anyone else is not read and costs nothing: it waits in a small "pending" queue until you
// approve the sender (the address joins the list and the message is processed) or discard it.
// Mail that failed DMARC is always refused.
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { parseEmail } from "./mime.js";
import { extractUrls } from "./store.js";
import { fileKind, MAX_FILE_BYTES } from "./files.js";

const MAX_LINKS = 5;
const MIN_ATTACHMENT_IMAGE = 15 * 1024; // smaller images are logos and signature icons

const MAX_PENDING = 10;
const PENDING_DAYS = 7;
export const isAddress = (s) => /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(String(s));

export function envSenders(env = process.env.EMAIL_ALLOWED_FROM || "") {
  return env.toLowerCase().split(/[\s,;]+/).filter(isAddress);
}

// Allowed senders = fixed ones from .env + the ones you added in the app.
export function allowedSenders(store) {
  return [...new Set([...envSenders(), ...(store?.meta?.emailSenders || [])])];
}

export async function setSenders(store, list) {
  store.meta.emailSenders = [...new Set(list.map((s) => String(s).trim().toLowerCase()).filter(isAddress))].slice(0, 100);
  await store.save();
  return store.meta.emailSenders;
}

const pendingDir = (dir) => path.join(dir, "pending-email");

// Keeps a message from an unknown sender for you to approve. Bounded: at most MAX_PENDING, for PENDING_DAYS.
async function hold(store, dir, raw, mail) {
  const now = Date.now();
  const list = (store.meta.pendingEmails || []).filter((p) => now - Date.parse(p.at) < PENDING_DAYS * 86400000);
  const sameSender = list.filter((p) => p.from === mail.from).length;
  if (sameSender >= 3) return; // one stranger can't fill the queue
  const id = crypto.randomBytes(8).toString("hex");
  await fs.mkdir(pendingDir(dir), { recursive: true });
  await fs.writeFile(path.join(pendingDir(dir), `${id}.eml`), raw, { mode: 0o600 });
  list.unshift({ id, from: mail.from, name: mail.fromRaw.slice(0, 120), subject: mail.subject.slice(0, 200), at: new Date(now).toISOString(), size: raw.length });
  for (const old of list.splice(MAX_PENDING)) await fs.rm(path.join(pendingDir(dir), `${old.id}.eml`), { force: true });
  store.meta.pendingEmails = list;
  await store.save();
}

export function pendingEmails(store) {
  return store.meta.pendingEmails || [];
}

// Approve: the sender joins the list and the held message is processed now. Discard: it is deleted.
export async function resolvePending(store, dir, id, approve, pipeline) {
  const item = pendingEmails(store).find((p) => p.id === id);
  if (!item) return { status: 404, error: "not found" };
  const file = path.join(pendingDir(dir), `${id}.eml`);
  let result = { status: 200 };
  if (approve) {
    await setSenders(store, [...(store.meta.emailSenders || []), item.from]);
    // Every held message from this sender is processed, not only this one.
    for (const p of pendingEmails(store).filter((x) => x.from === item.from)) {
      const raw = await fs.readFile(path.join(pendingDir(dir), `${p.id}.eml`)).catch(() => null);
      if (raw) result = await handleEmail(raw, { pipeline, store, dir });
    }
  }
  const drop = approve ? pendingEmails(store).filter((x) => x.from === item.from) : [item];
  for (const p of drop) await fs.rm(path.join(pendingDir(dir), `${p.id}.eml`), { force: true });
  store.meta.pendingEmails = pendingEmails(store).filter((x) => !drop.includes(x));
  await store.save();
  await fs.rm(file, { force: true });
  return result;
}

// Removes the parts of a forwarded message that are not content: our own quoting markers,
// signatures after "-- ", and "Sent from my phone" lines.
function cleanBody(text) {
  return text
    .split(/\n-- \n/)[0]
    .replace(/^(Sent from|Enviado do|Enviado de|Get Outlook for) .*$/gim, "")
    .trim();
}

// Links that are never what you meant to save.
const NOISE = /unsubscribe|descadastr|optout|opt-out|manage.?preferences|view.?in.?browser|mailto:|\/track\/|list-manage\.com|aka\.ms\/getoutlook/i;

export async function handleEmail(raw, { pipeline, store, dir, allowed = allowedSenders(store), source = "email", envelopeFrom = "" }) {
  const mail = parseEmail(raw);
  if (/\bdmarc=fail\b/i.test(mail.authResults)) return { status: 403, error: "message failed DMARC", code: "dmarc" };
  if (!mail.from) return { status: 403, error: "message without a sender", code: "sender" };
  // The visible From is what DMARC protects, so that is what we check. The envelope sender often
  // differs for legitimate mail (aliases, forwarding), so it is only logged.
  if (!allowed.includes(mail.from)) {
    console.error(`email held from ${mail.from} (envelope ${envelopeFrom || "?"})`);
    if (store && dir) await hold(store, dir, raw, mail);
    // 202: accepted but not processed. The sender gets no bounce and learns nothing.
    return { status: 202, code: "pending", saved: [] };
  }

  const subject = mail.subject.replace(/^((fwd?|enc|tr|res|re):\s*)+/i, "").trim();
  const body = cleanBody(mail.text);
  const saved = [];
  const skipped = [];

  for (const a of mail.attachments) {
    const type = fileKind(a.name, a.type);
    if (!type) { skipped.push(a.name || a.type); continue; }
    if (type.kind === "image" && a.buffer.length < MIN_ATTACHMENT_IMAGE) continue;
    if (a.buffer.length > MAX_FILE_BYTES) { skipped.push(`${a.name} (too large)`); continue; }
    const r = await pipeline.saveFile({ buffer: a.buffer, name: a.name || `${subject || "attachment"}${type.ext}`, mime: a.type, note: subject, source });
    saved.push({ id: r.link.id, duplicate: r.duplicate });
  }

  const links = [...new Set(extractUrls(body))].filter((u) => !NOISE.test(u));
  if (links.length && links.length <= MAX_LINKS) {
    const note = [subject, body.replace(/https?:\/\/\S+/g, " ").replace(/\s+/g, " ").trim()].filter(Boolean).join("\n").slice(0, 1000);
    for (const url of links) {
      const r = await pipeline.saveLink({ url, note, source });
      saved.push({ id: r.link.id, duplicate: r.duplicate });
    }
  } else if (body.length >= 200 || (!saved.length && body)) {
    // A newsletter or a written message: the email itself is the reading.
    const name = `${(subject || "Email").replace(/[\\/:*?"<>|]/g, " ").slice(0, 100)}.txt`;
    const text = [subject, mail.fromRaw && `From: ${mail.fromRaw}`, "", body].filter((x) => x !== undefined).join("\n");
    const r = await pipeline.saveFile({ buffer: Buffer.from(text, "utf8"), name, mime: "text/plain", note: "", source });
    saved.push({ id: r.link.id, duplicate: r.duplicate });
  }

  if (!saved.length) return { status: 422, error: "nothing to save in this email", code: "empty", skipped };
  return { status: 201, saved, skipped };
}
