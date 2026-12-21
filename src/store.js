// Storage in a single JSON file: easy to copy, inspect and back up.
// Good for tens of thousands of links for one person.
import { isAutomatic } from "./config.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { LANG, localCategory, strings, t } from "./i18n.js";

export const STATUSES = ["unread", "read", "archived"];
export const CONTENT_TYPES = ["article", "news", "video", "podcast", "paper", "post", "tool", "repository", "course", "book", "other"];
export const INTENTS = ["read", "study", "try", "reference", "share"];
export const TIMELINESS = ["evergreen", "dated"];
export const VERDICTS = ["read", "maybe", "skip"];
export const PRIORITIES = ["high", "medium", "low"];
export const MAX_CONTENT = 15000;

// Example project on first run (disabled), to show the format. Edit or delete it on the Projects page.
export const DRAFT_PROJECTS = [{ name: t.draftProjectName, description: t.draftProjectDescription, active: false }];

// Fields the curator agent may change. Everything else belongs to the user or to extraction.
const AGENT_FIELDS = ["category", "subtopic", "tags", "contentType", "intent", "timeliness", "summary", "status"];
const EDITABLE = ["url", "content", "needsContent", "readerStatus", "rereadRequestedAt", "captureAcceptedAt", "analysis", "title", "note", "category", "subtopic", "tags", "summary", "status", "description", "classifiedBy",
  "contentType", "intent", "timeliness", "language", "siteName", "publishedAt", "readingMinutes", "locked", "attempts",
  "deep", "deepStatus", "stage", "outcome", "actions", "brain", "pageText"];
// Where an item is on the way from "saved" to "used": "" (triaged only), analyzed (has an action plan),
// acting (you took an action), applied (it was used, with an outcome note), dropped (decided not to).
export const STAGES = ["", "analyzed", "acting", "applied", "dropped"];

export function migrateCategories(data, lang) {
  if (data.meta?.categoryLang === lang) return data;
  const sourceLang = lang === "en" ? "pt-BR" : "en";
  let switching = data.meta?.categoryLang === sourceLang;
  function local(name) {
    const result = localCategory(name, lang);
    if (result !== name) switching = true;
    return result;
  }

  const links = data.links.map(l => ({ ...l, category: local(l.category) }));
  const topics = new Map();
  for (const [name, topic] of Object.entries(data.taxonomy)) {
    const key = local(name);
    const previous = topics.get(key);
    if (!previous) {
      topics.set(key, topic);
      continue;
    }
    const [target, source] = name === key ? [topic, previous] : [previous, topic];
    topics.set(key, {
      ...source, ...target,
      description: target.description?.trim() ? target.description : source.description,
      subtopics: [...new Set([...(target.subtopics || []), ...(source.subtopics || [])])],
    });
  }
  const taxonomy = Object.fromEntries(topics);
  const meta = { ...data.meta, categoryLang: lang };
  // Only items, taxonomy and the marker decide a switch. Marking a library in the
  // language it already uses must not rewrite a legacy mixed journal.
  if (!switching && !data.meta?.categoryLang) {
    // No marker: names already in the target language show the library uses it.
    // Without any such evidence (e.g. every link deleted), the journal decides.
    const target = strings(lang).defaultCategories;
    const evidence = links.some(l => target.includes(l.category)) || Object.keys(taxonomy).some(k => target.includes(k));
    switching = !evidence && data.journal.some(e => (e.changes || []).some(c => c.field === "category"
      && ["from", "to"].some(f => f in c && localCategory(c[f], lang) !== c[f])));
  }
  if (!switching) return { ...data, links, taxonomy, meta };
  // Legacy journals can contain both spellings (e.g. IA → AI). Keep only
  // exceptions to the source language so a reversal can recover the original.
  const originals = {};
  const journal = data.journal.map(entry => {
    if (!entry.changes) return entry;
    const changes = entry.changes.map((c, i) => {
      if (c.field !== "category") return c;
      const change = { ...c };
      for (const field of ["from", "to"]) {
        if (!(field in c)) continue;
        const key = `${entry.id}:${i}:${field}`;
        if (localCategory(c[field], sourceLang) !== c[field]) originals[key] = c[field];
        change[field] = data.meta?.categoryJournal?.[key] ?? localCategory(c[field], lang);
      }
      return change;
    });
    return { ...entry, changes };
  });
  if (Object.keys(originals).length) meta.categoryJournal = originals;
  else delete meta.categoryJournal;
  return { ...data, links, taxonomy, journal, meta };
}

// On Windows an antivirus or indexer can hold the file for a moment, and the rename fails. Try again briefly.
async function replaceFile(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.rename(from, to);
    } catch (err) {
      if (attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes(err.code)) throw err;
      await new Promise((r) => setTimeout(r, 20 * 2 ** attempt));
    }
  }
}

export class Store {
  constructor(file) {
    this.file = file;
    this.links = [];
    this.taxonomy = {};
    this.journal = [];
    this.digests = [];
    this.meta = { categoryLang: LANG };
    this.projects = null;
    this.writing = Promise.resolve();
  }

  async load() {
    try {
      const data = JSON.parse(await fs.readFile(this.file, "utf8"));
      this.links = data.links ?? [];
      this.taxonomy = data.taxonomy ?? {};
      this.journal = data.journal ?? [];
      this.digests = data.digests ?? [];
      this.meta = data.meta ?? {};
      this.projects = data.projects ?? null;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      await fs.mkdir(path.dirname(this.file), { recursive: true });
    }
    for (const l of this.links) normalizeLink(l);
    if (!Array.isArray(this.projects)) this.projects = DRAFT_PROJECTS.map((p) => ({ ...p }));
    const migrated = migrateCategories(this, LANG);
    if (migrated !== this) {
      const { links, taxonomy, journal, meta } = migrated;
      Object.assign(this, { links, taxonomy, journal, meta });
      await this.save();
    }
    return this;
  }

  // Serialized, atomic writes (temp file + rename). A failed write rejects for its caller only: the next one
  // starts clean and writes everything still in memory, including the change whose own write failed.
  save() {
    this.writing = this.writing.catch(() => {}).then(async () => {
      const tmp = `${this.file}.${process.pid}.tmp`;
      const data = { version: 3, links: this.links, taxonomy: this.taxonomy, journal: this.journal, digests: this.digests, meta: this.meta, projects: this.projects };
      await fs.writeFile(tmp, JSON.stringify(data, null, 2));
      await replaceFile(tmp, this.file);
    });
    return this.writing;
  }

  findByUrl(url) {
    const key = normalizeUrl(url);
    return this.links.find((l) => normalizeUrl(l.url) === key);
  }

  get(id) {
    return this.links.find((l) => l.id === id);
  }

  async add(fields) {
    const now = new Date().toISOString();
    const link = normalizeLink({
      id: crypto.randomUUID(),
      url: fields.url,
      title: fields.title || fields.url,
      note: fields.note || "",
      content: (fields.content || "").slice(0, MAX_CONTENT),
      readerStatus: fields.readerStatus,
      category: localCategory(fields.category) || t.other,
      status: "unread",
      source: fields.source || "web",
      classifiedBy: fields.classifiedBy || "pending",
      file: fields.file || null,
      createdAt: now,
      updatedAt: now,
    });
    this.links.unshift(link);
    await this.save();
    return link;
  }

  async update(id, patch) {
    const link = this.get(id);
    if (!link) return null;
    if (patch.status && !STATUSES.includes(patch.status)) throw new Error("invalid status");
    for (const key of EDITABLE) {
      if (patch[key] === undefined) continue;
      link[key] = key === "category" ? localCategory(patch[key]) : patch[key];
    }
    if (patch.status === "read" && !link.readAt) link.readAt = new Date().toISOString();
    link.updatedAt = new Date().toISOString();
    await this.save();
    return link;
  }

  async remove(id) {
    const before = this.links.length;
    this.links = this.links.filter((l) => l.id !== id);
    if (this.links.length !== before) await this.save();
    return this.links.length !== before;
  }

  // Agent changes are always journaled and reversible. Links the user locked are skipped.
  async applyChanges(actor, action, summary, changes) {
    const applied = [];
    for (const c of changes) {
      const link = this.get(c.linkId);
      if (!link || !AGENT_FIELDS.includes(c.field)) continue;
      if (link.locked && ["category", "subtopic"].includes(c.field)) continue;
      const from = link[c.field];
      if (JSON.stringify(from) === JSON.stringify(c.to)) continue;
      link[c.field] = c.to;
      link.updatedAt = new Date().toISOString();
      applied.push({ linkId: c.linkId, field: c.field, from, to: c.to });
    }
    if (!applied.length) return null;
    return this.log(actor, action, summary, applied);
  }

  async log(actor, action, summary, changes = []) {
    const entry = { id: crypto.randomUUID(), at: new Date().toISOString(), actor, action, summary, changes, undone: false };
    this.journal.unshift(entry);
    this.journal = this.journal.slice(0, 1000);
    await this.save();
    return entry;
  }

  async undo(entryId) {
    const entry = this.journal.find((e) => e.id === entryId);
    if (!entry || entry.undone) return null;
    for (const c of [...entry.changes].reverse()) {
      if (c.kind === "taxonomy") {
        const name = localCategory(c.name);
        if (c.from === undefined) delete this.taxonomy[name];
        else this.taxonomy[name] = c.from;
        continue;
      }
      const link = this.get(c.linkId);
      if (link && JSON.stringify(link[c.field]) === JSON.stringify(c.to)) {
        link[c.field] = c.field === "category" ? localCategory(c.from) : c.from;
      }
    }
    entry.undone = true;
    await this.save();
    return entry;
  }

  async setTaxonomy(actor, name, value) {
    const from = this.taxonomy[name];
    if (value === null) delete this.taxonomy[name];
    else this.taxonomy[name] = { description: "", subtopics: [], ...from, ...value };
    return this.log(actor, "taxonomy", t.topicUpdated(name), [{ kind: "taxonomy", name, from, to: this.taxonomy[name] }]);
  }

  categories() {
    const map = new Map();
    for (const l of this.links) {
      const c = map.get(l.category) ?? { name: l.category, total: 0, unread: 0, subtopics: {} };
      c.total += 1;
      if (l.status === "unread") c.unread += 1;
      if (l.subtopic) {
        const s = (c.subtopics[l.subtopic] ??= { name: l.subtopic, total: 0, unread: 0 });
        s.total += 1;
        if (l.status === "unread") s.unread += 1;
      }
      map.set(l.category, c);
    }
    return [...map.values()]
      .map((c) => ({
        ...c,
        description: this.taxonomy[c.name]?.description || "",
        subtopics: Object.values(c.subtopics).sort((a, b) => b.total - a.total),
      }))
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  }

  query(f = {}) {
    const needle = f.q?.toLowerCase().trim();
    const from = f.from ? new Date(f.from) : null;
    const to = f.to ? new Date(f.to) : null;
    const dateField = f.dateField === "publishedAt" ? "publishedAt" : "createdAt";
    let out = this.links.filter((l) => {
      if (f.category && l.category !== f.category) return false;
      if (f.subtopic && l.subtopic !== f.subtopic) return false;
      if (f.status && l.status !== f.status) return false;
      if (f.type && l.contentType !== f.type) return false;
      if (f.intent && l.intent !== f.intent) return false;
      if (f.timeliness && l.timeliness !== f.timeliness) return false;
      if (f.length && readingBucket(l.readingMinutes) !== f.length) return false;
      if (f.tag && !(l.tags || []).includes(f.tag)) return false;
      if (f.source && l.source !== f.source) return false;
      if (f.project && topProject(l) !== f.project) return false;
      if (f.stage && !String(f.stage).split(",").includes(l.stage || "")) return false;
      if (f.verdict && l.analysis?.verdict !== f.verdict) return false;
      if (f.needsContent && !l.needsContent) return false;
      if (f.brain === "triage" && !(l.brain?.reading && !l.brain.decision)) return false;
      if (f.brain === "autokept") {
        if (l.brain?.decision !== "keep" || !isAutomatic(l.brain)) return false;
        const age = Date.now() - Date.parse(l.brain.decidedAt);
        if (!(age >= 0 && age <= 7 * 86400000)) return false;
      }
      if (f.brain === "autodiscarded" && !(l.brain?.decision === "discard" && isAutomatic(l.brain))) return false;
      if (from || to) {
        const d = l[dateField] ? new Date(l[dateField]) : null;
        if (!d || (from && d < from) || (to && d > to)) return false;
      }
      if (needle) {
        const hay = [l.title, l.url, l.description, l.note, l.summary, l.category, l.subtopic, l.siteName, l.analysis?.reason, l.analysis?.action, ...(l.tags || [])]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
    if (f.sort === "oldest") out = [...out].reverse();
    if (f.sort === "published") out = [...out].sort((a, b) => (b.publishedAt || "").localeCompare(a.publishedAt || ""));
    if (f.sort === "shortest") out = [...out].sort((a, b) => (a.readingMinutes || 999) - (b.readingMinutes || 999));
    return out;
  }

  // Counts for the UI filters.
  facets(links) {
    const count = (fn) => {
      const m = {};
      for (const l of links) {
        const k = fn(l);
        if (k) m[k] = (m[k] || 0) + 1;
      }
      return m;
    };
    return {
      type: count((l) => l.contentType),
      intent: count((l) => l.intent),
      timeliness: count((l) => l.timeliness),
      length: count((l) => readingBucket(l.readingMinutes)),
      month: count((l) => l.createdAt?.slice(0, 7)),
      source: count((l) => l.source),
      project: count((l) => topProject(l)),
      verdict: count((l) => l.analysis?.verdict),
    };
  }
}

// "I have N minutes, what should I read?" Favors what fits the time and dated content that is aging.
export function suggest(links, { minutes = 0, category = "", limit = 5 } = {}) {
  const now = Date.now();
  const scored = links
    .filter((l) => l.status === "unread" && (!category || l.category === category))
    .filter((l) => !minutes || !l.readingMinutes || l.readingMinutes <= minutes)
    .map((l) => {
      const ageDays = (now - new Date(l.createdAt).getTime()) / 86400000;
      let score = 0;
      const why = [];
      if (l.timeliness === "dated") {
        score += 3 + Math.min(ageDays, 14) / 7;
        why.push(ageDays > 7 ? t.reasonDatedOld : t.reasonDated);
      }
      if (["read", "study"].includes(l.intent)) score += 1;
      const a = l.analysis;
      if (a?.verdict === "skip") score -= 3;
      if (a?.priority === "high") score += 2;
      else if (a?.priority === "medium") score += 1;
      const top = topProject(l);
      if (top && a?.priority !== "low") why.push(t.reasonForProject(t.priority[a.priority], top));
      if (minutes && l.readingMinutes) {
        score += 1 - Math.abs(minutes - l.readingMinutes) / minutes;
        why.push(`${l.readingMinutes} min`);
      } else if (minutes && !l.readingMinutes) {
        score -= 1;
      }
      score += Math.min(ageDays, 60) / 60;
      return { link: l, score, reason: why.join(", ") || t.reasonOldest };
    })
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ link, reason }) => ({ ...link, reason }));
}

// Highest-scoring project, if the score is 50 or more.
export function topProject(l) {
  const best = (l.analysis?.projects || []).reduce((b, p) => (p.score > (b?.score ?? 0) ? p : b), null);
  return best && best.score >= 50 ? best.name : "";
}

export function readingBucket(min) {
  if (!min) return "";
  if (min <= 5) return "quick";
  if (min <= 15) return "medium";
  return "long";
}

// Data saved by the first, Portuguese-only version used Portuguese values. Map them once on load.
const LEGACY = {
  contentType: { artigo: "article", notícia: "news", vídeo: "video", thread: "post", ferramenta: "tool", repositório: "repository", curso: "course", livro: "book", outro: "other" },
  intent: { ler: "read", estudar: "study", testar: "try", referência: "reference", compartilhar: "share" },
  timeliness: { perene: "evergreen", datado: "dated" },
  verdict: { ler: "read", talvez: "maybe", pular: "skip" },
  priority: { alta: "high", média: "medium", baixa: "low" },
  basis: { texto: "text", título: "title" },
  readerStatus: { verificação: "verification", "sem texto": "no-text", erro: "error" },
  source: { leitor: "reader" },
};
const fromLegacy = (field, v) => LEGACY[field][v] ?? v;

function migrateLegacy(l) {
  for (const f of ["contentType", "intent", "timeliness", "source"]) if (l[f]) l[f] = fromLegacy(f, l[f]);
  if (l.analysis) {
    l.analysis.verdict = fromLegacy("verdict", l.analysis.verdict);
    l.analysis.priority = fromLegacy("priority", l.analysis.priority);
    if (l.analysis.basis) l.analysis.basis = fromLegacy("basis", l.analysis.basis);
  }
  if (l.readerStatus?.status) l.readerStatus.status = fromLegacy("readerStatus", l.readerStatus.status);
  return l;
}

function normalizeLink(l) {
  migrateLegacy(l);
  return Object.assign(l, {
    description: l.description ?? "",
    note: l.note ?? "",
    subtopic: l.subtopic ?? "",
    tags: l.tags ?? [],
    summary: l.summary ?? "",
    contentType: l.contentType ?? "",
    intent: l.intent ?? "",
    timeliness: l.timeliness ?? "",
    language: l.language ?? "",
    siteName: l.siteName ?? "",
    publishedAt: l.publishedAt ?? "",
    readingMinutes: l.readingMinutes ?? 0,
    locked: l.locked ?? l.classifiedBy === "manual",
    content: l.content ?? "",
    needsContent: l.needsContent ?? false,
    analysis: l.analysis ?? null,
    readerStatus: l.readerStatus ?? null,
    file: l.file ?? null,
    deep: l.deep ?? null,
    deepStatus: l.deepStatus ?? "",
    stage: l.stage ?? "",
    outcome: l.outcome ?? "",
    actions: l.actions ?? [],
    brain: l.brain ?? null,
    pageText: l.pageText ?? "",
    attempts: l.attempts ?? 0,
  });
}

// Strip tracking parameters so the same article is not saved twice.
export function normalizeUrl(raw) {
  try {
    const u = new URL(raw);
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|igshid|mc_|ref_src|si$)/i.test(key)) u.searchParams.delete(key);
    }
    u.hostname = u.hostname.replace(/^www\./, "");
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) u.pathname = u.pathname.slice(0, -1);
    let s = u.toString();
    if (s.endsWith("/")) s = s.slice(0, -1);
    return s;
  } catch {
    return raw;
  }
}

// All links in a text (e.g. a WhatsApp message with several), without repeats.
// Trailing punctuation belongs to the sentence, not the link: "see https://a.com/x." or "(https://a.com/x)".
// A closing ")" or "]" stays when the URL opened it, as in https://en.wikipedia.org/wiki/Mercury_(planet).
export function trimUrl(url) {
  let u = String(url);
  for (;;) {
    const last = u.at(-1);
    if (/[.,;:!?'"*]/.test(last)) u = u.slice(0, -1);
    else if (last === ")" && count(u, ")") > count(u, "(")) u = u.slice(0, -1);
    else if (last === "]" && count(u, "]") > count(u, "[")) u = u.slice(0, -1);
    else return u;
  }
}
const count = (s, ch) => s.split(ch).length - 1;

export function extractUrls(text, max = 20) {
  const found = String(text || "").match(/https?:\/\/[^\s<>"']+/gi) || [];
  return [...new Set(found.map(trimUrl))].slice(0, max);
}

// Android often sends the link inside the "text" field (e.g. "Look at this https://...").
export function extractUrl(...candidates) {
  for (const c of candidates) {
    if (!c) continue;
    const m = String(c).match(/https?:\/\/[^\s<>"']+/i);
    if (m) return trimUrl(m[0]);
  }
  return null;
}
