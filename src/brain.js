// Brain triage: an optional client (BRAIN_CLIENT) reads saved items for you. It may keep a verified reading for an
// active front (one of your ongoing subjects) or discard an untouched item.
// The owner can override either decision. An override prevents further automatic decisions.
import crypto from "node:crypto";
import { MAX_CONTENT } from "./store.js";
import { emit } from "./webhooks.js";
import { BRAIN_CLIENT, SOURCE_SUFFIX, TIMEZONE, NUDGE_HOURS, NUDGE_DAILY_LIMIT, isAutomatic } from "./config.js";

export const SUGGESTIONS = ["keep", "discard", "nobasis"];
export const BASES = ["text", "summary", "title"];
export const DECISIONS = ["keep", "discard", ""];

export const textOf = (l) => (l.content || l.pageText || "").slice(0, MAX_CONTENT);
export const textHash = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
const topScore = (l) => l.analysis?.projects?.[0]?.score ?? 0;

export function brainItem(l) {
  const text = textOf(l);
  return {
    id: l.id, url: l.url, title: l.title, siteName: l.siteName, publishedAt: l.publishedAt, createdAt: l.createdAt,
    note: l.note, tags: l.tags, category: l.category, subtopic: l.subtopic, contentType: l.contentType,
    summary: l.summary, analysis: l.analysis, deep: l.deep, text, textHash: textHash(text), brain: l.brain ?? null,
  };
}

// Shared capture requirements. An empty reason permits the next check.
function readingBlock(l, suggestion, allowAutomaticKeep = false) {
  const b = l.brain;
  if (b?.decision && !(allowAutomaticKeep && b.decision === "keep" && isAutomatic(b))) return "already decided";
  if (b?.autoUndoneAt) return "you undid an automatic decision";
  if (b?.suggestion !== suggestion) return suggestion === "keep" ? "the reading does not suggest keeping" : "the reading does not suggest discarding";
  if (b.basis !== "text") return "the reading was not based on the text";
  if (typeof b.model !== "string" || !b.model.endsWith(SOURCE_SUFFIX)) return "the primary source was not opened";
  if (["login", "verification", "no-text", "error", "partial"].includes(l.readerStatus?.status)) return "the capture failed or was incomplete";
  if (!b.textHash || b.textHash !== textHash(textOf(l))) return "the text changed since it was read";
  if (l.needsContent) return "the item still has no text";
  if (/\[(audio not transcribed|áudio não transcrito)/.test(textOf(l))) return "the audio was not transcribed";
  return "";
}

function keepBlock(l, allowAutomaticKeep) {
  const why = readingBlock(l, "keep", allowAutomaticKeep);
  if (why) return why;
  if (l.captureAcceptedAt) return "the owner accepted an incomplete capture";
  if (!l.brain.front) return "no active front";
  return "";
}

export function autoKeepBlock(l) {
  return keepBlock(l, false);
}

export function nudgeBlock(l) {
  if (l.brain?.nudgedAt) return "already recommended";
  if (l.brain?.decidedBy === "owner") return "owner decision";
  // Archiving or closing the plan is the owner's word on the item, even without a triage decision.
  if (l.status === "archived") return "the owner archived it";
  if (["applied", "dropped"].includes(l.stage)) return "the owner closed its plan";
  return keepBlock(l, true);
}

export function autoDiscardBlock(l) {
  const why = readingBlock(l, "discard");
  if (why) return why;
  if (l.deep || l.deepStatus) return "an action plan exists";
  if (l.actions?.length) return "actions were taken on it";
  if (l.note) return "it has a note";
  if (l.stage) return "it has a stage";
  if (l.locked || l.classifiedBy === "manual") return "you worked on it";
  return "";
}

// toRead: no decision yet, and no reading (or the text changed since it was read), best project score first.
// toFile: a keep decision is awaiting filing. The client rechecks active fronts before deciding toKeep.
export function brainQueue(store, limit = 50) {
  const n = Math.max(1, Math.min(200, Math.floor(Number(limit)) || 50));
  const byRank = (a, b) => topScore(b) - topScore(a) || String(b.createdAt).localeCompare(String(a.createdAt));
  const toRead = [], toFile = [], toDiscard = [], toKeep = [], toUnfile = [], toNudge = [];
  for (const l of store.links) {
    const b = l.brain;
    if (b?.unfilePath || b?.unfilePending) toUnfile.push(l);
    if (b?.decision === "keep" && !b.filedAt) toFile.push(l);
    if (!nudgeBlock(l)) toNudge.push(l);
    if (b?.decision) continue;
    if (!autoKeepBlock(l)) toKeep.push(l);
    if (!autoDiscardBlock(l)) toDiscard.push(l);
    if (!b?.reading || b.textHash !== textHash(textOf(l))) toRead.push(l);
  }
  const filed = (l) => Number(l.brain.decision === "keep" && !!l.brain.filedAt);
  toNudge.sort((a, b) => filed(b) - filed(a) || byRank(a, b));
  toRead.sort(byRank);
  toFile.sort((a, b) => String(a.brain.decidedAt).localeCompare(String(b.brain.decidedAt)));
  const items = (links) => links.slice(0, n).map(brainItem);
  return { toRead: items(toRead), toFile: items(toFile), toDiscard: items(toDiscard.sort(byRank)), toKeep: items(toKeep.sort(byRank)), toUnfile: items(toUnfile), toNudge: items(toNudge) };
}

const localDay = new Intl.DateTimeFormat("sv-SE", { timeZone: TIMEZONE });
const localHour = new Intl.DateTimeFormat("en-GB", { timeZone: TIMEZONE, hour: "2-digit", hourCycle: "h23" });

export async function markNudged(store, id, body = {}, now = new Date()) {
  const l = store.get(id);
  if (!l) return { status: 404, error: "not found" };
  const day = localDay.format(now);
  if (body?.channel === "whatsapp") {
    const b = l.brain;
    if (!b?.nudgedAt || b.nudgeDay !== day || !["card", "whatsapp"].includes(b.nudgeChannel)) {
      return { status: 409, error: "no card today" };
    }
    if (b.nudgeChannel === "whatsapp") return { status: 200, unchanged: true, brain: b };
    const brain = { ...b, nudgeChannel: "whatsapp", whatsappAt: now.toISOString() };
    await store.update(id, { brain });
    return { status: 200, brain };
  }
  if (body?.channel !== "card") return { status: 400, error: "channel must be card or whatsapp" };
  const why = nudgeBlock(l);
  if (why) return { status: 409, error: why };
  // The day's count lives in meta too, so deleting a recommended item does not give the slot back.
  const counted = store.meta?.nudges?.day === day ? Number(store.meta.nudges.count) || 0 : 0;
  const used = Math.max(counted, store.links.filter(item => item.brain?.nudgeDay === day).length);
  if (used >= NUDGE_DAILY_LIMIT) return { status: 409, error: "daily limit reached" };
  const hour = Number(localHour.format(now));
  if (hour < NUDGE_HOURS.from || hour >= NUDGE_HOURS.to) return { status: 409, error: "outside recommendation window" };
  if (store.meta) store.meta.nudges = { day, count: used + 1 };
  const brain = { ...l.brain, nudgedAt: now.toISOString(), nudgeDay: day, nudgeChannel: "card" };
  await store.update(id, { brain });
  return { status: 200, brain };
}

export function recentNudges(store, days, now = new Date()) {
  const count = Math.max(1, Math.min(30, Math.floor(Number(days)) || 7));
  const since = now.getTime() - count * 86400000;
  return store.links.filter(l => {
    const at = Date.parse(l.brain?.nudgedAt);
    return at >= since && at <= now;
  }).sort((a, b) => b.brain.nudgedAt.localeCompare(a.brain.nudgedAt)).map(({ id, title, url, brain: b }) => ({
    id, title: title || "", url: /^https?:\/\//i.test(url) && URL.canParse(url) ? url : "",
    front: b.front || "", reason: b.reason || "", keep: b.keep || [],
    nudgedAt: b.nudgedAt, nudgeChannel: b.nudgeChannel,
    decision: b.decision || "", decidedBy: b.decidedBy || "", filedPath: b.filedPath || "",
  }));
}

export async function putReading(store, id, body = {}) {
  const l = store.get(id);
  if (!l) return { status: 404, error: "not found" };
  if (!SUGGESTIONS.includes(body.suggestion)) return { status: 400, error: `suggestion must be one of ${SUGGESTIONS.join(", ")}` };
  if (!BASES.includes(body.basis)) return { status: 400, error: `basis must be one of ${BASES.join(", ")}` };
  if (body.keep !== undefined && !Array.isArray(body.keep)) return { status: 400, error: "keep must be a list" };
  const keep = (body.keep || []).map((k) => String(k).trim().slice(0, 300)).filter(Boolean).slice(0, 6);
  // Decision and filing data written by you or by the filing step are never overwritten here.
  const { decision, decidedAt, decidedBy, filedAt, filedPath, archivedByDiscard } = l.brain || {};
  const brain = {
    ...(l.brain || {}),
    suggestion: body.suggestion,
    reading: String(body.reading || "").slice(0, 1500),
    keep,
    reason: String(body.reason || "").slice(0, 500),
    model: String(body.model || "").slice(0, 60),
    basis: body.basis,
    front: typeof body.front === "string" && /^[a-z0-9][a-z0-9-]{0,59}$/.test(body.front) ? body.front : "",
    textHash: /^[0-9a-f]{1,64}$/i.test(String(body.textHash || "")) ? String(body.textHash).toLowerCase() : "",
    readAt: new Date().toISOString(),
    decision, decidedAt, decidedBy, filedAt, filedPath, archivedByDiscard,
  };
  for (const k of Object.keys(brain)) if (brain[k] === undefined) delete brain[k];
  await store.update(id, { brain });
  emit("brain.read", { link_id: id, brain });
  return { status: 200, brain, link: store.get(id) };
}

// Without a reported path (the client wrote the note but its acknowledgement was lost), the client looks the note up by id.
function queueRemoval(brain) {
  if (!brain.filedPath) { if (!brain.unfilePath) brain.unfilePending = true; return; }
  brain.unfilePath ||= brain.filedPath;
  delete brain.unfilePending;
  delete brain.filedPath;
  delete brain.filedAt;
}

// Check eligibility again at decision time, even if the item was queued.
export async function decide(store, id, body = {}, client = "owner") {
  const l = store.get(id);
  if (!l) return { status: 404, error: "not found" };
  const decision = body.decision;
  if (!DECISIONS.includes(decision)) return { status: 400, error: 'decision must be "keep", "discard" or ""' };
  const decidedBy = client === BRAIN_CLIENT ? BRAIN_CLIENT : "owner";
  if (decidedBy !== "owner") {
    if (!decision) return { status: 403, error: "only the owner can undo" };
    const why = decision === "keep" ? autoKeepBlock(l) : autoDiscardBlock(l);
    if (why) return { status: 409, error: `not ${decision === "keep" ? "kept" : "discarded"}: ${why}` };
  }
  const brain = { ...(l.brain || {}) };
  const patch = {};
  const overridesBrain = isAutomatic(brain) && decision !== brain.decision;
  if (decidedBy === "owner" && (overridesBrain || (decision === "" && brain.decision))) {
    brain.autoUndoneAt = new Date().toISOString();
    if (overridesBrain && brain.decision === "keep") queueRemoval(brain);
  }
  if (decision === "") {
    delete brain.decision;
    delete brain.decidedAt;
    delete brain.decidedBy;
    if (brain.archivedByDiscard && l.status === "archived") patch.status = "unread";
    delete brain.archivedByDiscard;
  } else {
    // A kept item that comes back to discard (or the reverse) must not be treated as filed.
    if (brain.decision && brain.decision !== decision) { delete brain.filedAt; delete brain.filedPath; }
    brain.decision = decision;
    brain.decidedAt = new Date().toISOString();
    brain.decidedBy = decidedBy;
    if (decision === "discard") {
      if (l.status !== "archived") { patch.status = "archived"; brain.archivedByDiscard = true; }
    } else if (brain.archivedByDiscard) {
      if (l.status === "archived") patch.status = "unread";
      delete brain.archivedByDiscard;
    }
  }
  patch.brain = Object.keys(brain).length ? brain : null;
  await store.update(id, patch);
  emit("brain.decided", { link_id: id, decision, brain: patch.brain });
  return { status: 200, brain: patch.brain, link: store.get(id) };
}

export async function markUnfiled(store, id) {
  const l = store.get(id);
  if (!l) return { status: 404, error: "not found" };
  if (l.brain?.unfilePath || l.brain?.unfilePending) {
    const brain = { ...l.brain };
    delete brain.unfilePath;
    delete brain.unfilePending;
    await store.update(id, { brain });
  }
  return { status: 200, brain: store.get(id).brain, link: store.get(id) };
}

export async function markFiled(store, id, body = {}) {
  const l = store.get(id);
  if (!l) return { status: 404, error: "not found" };
  const brain = { ...(l.brain || {}), filedAt: new Date().toISOString(), filedPath: String(body.path || "").slice(0, 200) };
  // Undo can arrive after the client wrote the file but before it reported the path.
  const undone = brain.autoUndoneAt && brain.decision !== "keep";
  if (undone) queueRemoval(brain);
  await store.update(id, { brain });
  if (!undone) emit("brain.filed", { link_id: id, path: brain.filedPath });
  return { status: 200, brain, link: store.get(id) };
}
