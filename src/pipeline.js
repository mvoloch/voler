// A link's journey: save at once; then read, classify and judge it against the projects in the background.
import crypto from "node:crypto";
import { fetchPageInfo } from "./extract.js";
import { classify } from "./classify.js";
import { analyzeForProjects } from "./analyze.js";
import { deepDive, shouldAutoDeepDive } from "./deepdive.js";
import { readScreenshot, MAX_IMAGE_BYTES } from "./vision.js";
import { extractText, fileKind, cleanName, storeFile, firstLine, filesDir } from "./files.js";
import { getClient } from "./llm.js";
import { emit } from "./webhooks.js";
import { MAX_CONTENT, extractUrl } from "./store.js";
import { t } from "./i18n.js";

const MIN_TEXT = 400; // below this, we assume the content could not be read
const LOGIN_SITES = ["linkedin.com", "instagram.com", "facebook.com", "threads.net", "x.com", "twitter.com"];

// The page a social site shows logged-out visitors instead of the post. It can be long, so length alone misses it.
const LOGIN_WALL = /(log in\s+sign up|sign up for instagram|sign in to view|join linkedin|agree & join linkedin|new to x\?|don.t miss what.s happening|entre ou cadastre-se|cadastre-se no instagram)/i;

// Only ask to "complete it on your computer" for login-walled social sites or pages that did not open at all.
export function needsText(url, text, page = {}) {
  if (!url.startsWith("http")) return false;
  const host = new URL(url).hostname.replace(/^www\./, "");
  const social = LOGIN_SITES.some((s) => host === s || host.endsWith(`.${s}`));
  if (social && LOGIN_WALL.test((text || "").slice(0, 1500))) return true;
  if ((text || "").length >= MIN_TEXT) return false;
  return social || !page.title;
}

export function createPipeline(store, { guidance = "", client, fetchPage = fetchPageInfo } = {}) {
  const llm = () => client ?? getClient();

  function taxonomyView() {
    return store.categories().map((c) => ({
      name: c.name,
      description: store.taxonomy[c.name]?.description || "",
      subtopics: [...new Set([...(store.taxonomy[c.name]?.subtopics || []), ...c.subtopics.map((s) => s.name)])],
    })).concat(
      Object.entries(store.taxonomy)
        .filter(([name]) => !store.links.some((l) => l.category === name))
        .map(([name, t]) => ({ name, description: t.description || "", subtopics: t.subtopics || [] })),
    );
  }

  async function saveLink({ url, title, note, source, content, captureStatus, readerCapture }) {
    const partial = captureStatus === "partial" ? { status: "partial", at: new Date().toISOString() } : null;
    content = (content || "").trim().slice(0, MAX_CONTENT);
    const existing = store.findByUrl(url);
    if (existing) {
      const patch = {};
      if (existing.status === "archived" && !readerCapture) patch.status = "unread";
      if (note && !existing.note.includes(note)) patch.note = [existing.note, note].filter(Boolean).join("\n");
      // A successful reread can confirm the saved text without replacing a longer copy.
      const sufficient = content.length >= MIN_TEXT;
      const improves = sufficient && content.length > (existing.content || "").length;
      if (improves) patch.content = content;
      if (improves || (sufficient && (partial || (readerCapture && existing.needsContent)))) {
        patch.needsContent = false;
        patch.rereadRequestedAt = null;
        // Longer text does not prove that all carousel cards were captured.
        if (existing.readerStatus?.status !== "partial") patch.readerStatus = null;
      }
      if (partial) patch.readerStatus = partial;
      if (Object.keys(patch).length) await store.update(existing.id, patch);
      const ready = improves ? enrich(existing.id).catch((err) => console.error("enrich failed", err.message)) : null;
      return { link: existing, duplicate: true, completed: improves, ready };
    }
    const link = await store.add({ url, title, note, source, content, readerStatus: partial, classifiedBy: "pending" });
    emit("link.saved", publicLink(link));
    // "ready" lets the caller wait for the analysis (e.g. to reply on WhatsApp with where it went).
    const ready = enrich(link.id).catch((err) => console.error("enrich failed", err.message));
    return { link, duplicate: false, ready };
  }

  // File (Word, PDF, PowerPoint, text, chat export): keep the original, create the item at once,
  // and read the text in the background. The same file sent twice is the same item (content hash).
  async function saveFile({ buffer, name, mime, note, source }) {
    const type = fileKind(name, mime);
    if (!type) throw Object.assign(new Error("file type not accepted"), { status: 415, code: "file-type" });
    const hash = crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 24);
    const url = `file:${hash}`;
    const existing = store.findByUrl(url);
    if (existing) {
      if (existing.status === "archived") await store.update(existing.id, { status: "unread" });
      return { link: existing, duplicate: true, ready: null };
    }
    const fileName = cleanName(name, type.ext);
    const stored = await storeFile(filesDir(store.file), hash, type.ext, buffer);
    const file = { name: fileName, type: type.mime, kind: type.kind, size: buffer.length, stored };
    // Photos and screenshots up to 5 MB are read by Claude; bigger images are just kept.
    const isImage = type.kind === "image" && buffer.length <= MAX_IMAGE_BYTES;
    const link = await store.add({ url, title: isImage ? t.printReading : t.fileReading, note, source, file, classifiedBy: "pending" });
    emit("link.saved", publicLink(link));
    const ready = isImage
      ? completeFromImage(link.id, buffer, type.mime)
      : completeFromFile(link.id, buffer, type.kind, fileName).catch((err) => console.error("file failed", err.message));
    return { link, duplicate: false, ready };
  }

  async function completeFromFile(id, buffer, kind, fileName) {
    const read = await extractText(buffer, kind, { client: llm() });
    const link = store.get(id);
    if (!link) return;
    const text = String(read.text || "").trim();
    // Clipboard notes from the Windows shortcut are named "Note <date>.txt": their first line says more.
    const isNote = kind === "text" && /^(Note|Nota) \d{4}-\d{2}-\d{2}/.test(fileName);
    const plainName = fileName.replace(/\.[^.]+$/, "");
    const title = read.isChat ? t.chatTitle(read.title || plainName) : read.title || (isNote ? firstLine(text) : "") || plainName;
    await store.update(id, { title, content: text.slice(0, MAX_CONTENT), contentType: read.isChat ? "post" : link.contentType });
    await enrich(id);
  }

  // Screenshot: create the item at once and read the image in the background.
  async function saveImage({ buffer, mediaType, text, note, source }) {
    const sharedUrl = extractUrl(text);
    if (sharedUrl && store.findByUrl(sharedUrl)) {
      const existing = store.findByUrl(sharedUrl);
      const ready = completeFromImage(existing.id, buffer, mediaType);
      return { link: existing, duplicate: true, ready };
    }
    const url = sharedUrl || `print:${crypto.randomUUID()}`;
    const link = await store.add({ url, title: t.printReading, note: [note, text && text.replace(sharedUrl || "", "").trim()].filter(Boolean).join("\n"), source, classifiedBy: "pending" });
    emit("link.saved", publicLink(link));
    const ready = completeFromImage(link.id, buffer, mediaType);
    return { link, duplicate: false, ready };
  }

  async function completeFromImage(id, buffer, mediaType) {
    try {
      const read = llm() ? await readScreenshot(buffer, mediaType, { client: llm() }) : null;
      const link = store.get(id);
      if (!link) return;
      if (read) {
        const patch = {
          content: [read.author && `Author: ${read.author}`, read.text].filter(Boolean).join("\n").slice(0, MAX_CONTENT),
          siteName: read.platform || link.siteName,
        };
        if (link.title === t.printReading) patch.title = read.title || t.printUntitled;
        // If the screenshot shows the link and we only have a placeholder, switch to the real link.
        if (link.url.startsWith("print:") && /^https?:\/\//.test(read.url) && !store.findByUrl(read.url)) patch.url = read.url;
        await store.update(id, patch);
      } else if (link.title === t.printReading) {
        await store.update(id, { title: t.printUnreadable });
      }
      await enrich(id);
    } catch (err) {
      console.error("screenshot failed", err.message);
    }
  }

  async function enrich(id, { force = false } = {}) {
    const link = store.get(id);
    if (!link) return;
    const page = link.url.startsWith("http") ? await fetchPage(link.url, { maxText: MAX_CONTENT }) : {};
    const text = link.content && link.content.length > (page.text || "").length ? link.content : page.text || link.content || "";
    const title =
      (link.title && link.title !== link.url && link.title !== t.printReading && link.title !== t.printUnreadable && link.title !== t.fileReading ? link.title : "") ||
      page.title ||
      link.file?.name ||
      (link.url.startsWith("print:") ? t.printNoText : link.url);
    const result = await classify(
      { url: link.url, title, description: page.description, text, note: link.note, siteName: page.siteName || link.siteName },
      taxonomyView(),
      guidance,
    );
    let current = store.get(id);
    if (!current) return;
    const keep = current.locked && !force;
    const words = text ? text.split(/\s+/).length : 0;
    await store.update(id, {
      title,
      pageText: text.slice(0, MAX_CONTENT),
      description: page.description || current.description,
      publishedAt: page.publishedAt || current.publishedAt,
      siteName: page.siteName || current.siteName,
      language: page.lang || current.language,
      readingMinutes: words > 50 ? Math.max(1, Math.round(Math.max(words, page.wordCount || 0) / 220)) : current.readingMinutes,
      category: keep ? current.category : result.category,
      subtopic: keep ? current.subtopic : result.subtopic,
      contentType: result.contentType || current.contentType,
      intent: result.intent || current.intent,
      timeliness: result.timeliness || current.timeliness,
      tags: result.tags.length ? result.tags : current.tags,
      summary: result.summary || current.summary,
      classifiedBy: keep ? "manual" : result.classifiedBy,
      attempts: (current.attempts || 0) + 1,
      // No readable text (login wall): the link waits to be completed from the computer or by a screenshot.
      needsContent: current.rereadRequestedAt && current.needsContent ? true : needsText(current.url, text, page),
    });

    // Judge against the projects, using whatever text we got.
    if (llm() && store.projects.some((p) => p.active)) {
      current = store.get(id);
      const analysis = await analyzeForProjects({ ...current, pageText: text }, store.projects, { client: llm() });
      if (analysis && store.get(id)) await store.update(id, { analysis });
    }
    emit("link.classified", publicLink(store.get(id)));
    // Worth reading with high priority: the action plan is written right away (daily cap applies).
    const done = store.get(id);
    if (done && llm() && shouldAutoDeepDive(done, store)) runDeepDive(id, { auto: true }).catch(() => {});
  }

  // Fetch the page again and keep only its text (for items saved before pageText existed).
  // Does not classify, judge or touch topic/lock.
  async function refreshPageText(id) {
    const link = store.get(id);
    if (!link) return null;
    const page = link.url.startsWith("http") ? await fetchPage(link.url, { maxText: MAX_CONTENT }) : {};
    const pageText = (page.text || "").slice(0, MAX_CONTENT);
    if (!store.get(id)) return null;
    // Do not wipe a stored text if the page did not open this time.
    if (pageText) await store.update(id, { pageText });
    // Without its own content, a login wall means the reader (or the extension) still has to fetch the post.
    const now = store.get(id);
    if (!now.content && pageText && !(now.rereadRequestedAt && now.needsContent)) {
      await store.update(id, { needsContent: needsText(now.url, pageText, page) });
    }
    return { chars: pageText.length, link: store.get(id) };
  }

  // Deep dive in the background: deepStatus is "running" until the plan is saved (or "failed").
  async function runDeepDive(id, { auto = false } = {}) {
    const link = store.get(id);
    if (!link || !llm() || link.deepStatus === "running") return null;
    await store.update(id, { deepStatus: "running" });
    const plan = await deepDive(link, store.projects, { client: llm(), filesDir: filesDir(store.file) });
    if (!store.get(id)) return null;
    if (plan.error) {
      await store.update(id, { deepStatus: plan.error });
      return plan;
    }
    const current = store.get(id);
    await store.update(id, { deep: { ...plan, auto }, deepStatus: "", stage: current.stage || "analyzed" });
    emit("link.analyzed", publicLink(store.get(id)));
    return plan;
  }

  async function reanalyze(id) {
    const link = store.get(id);
    if (!link || !llm()) return null;
    const analysis = await analyzeForProjects(link, store.projects, { client: llm() });
    if (analysis) await store.update(id, { analysis });
    return analysis;
  }

  return { saveLink, saveImage, saveFile, enrich, refreshPageText, reanalyze, runDeepDive, taxonomyView };
}

export function publicLink(l) {
  const { attempts, content, pageText, ...rest } = l;
  return { ...rest, hasContent: Boolean(content), hasText: Boolean(content?.trim() || pageText?.trim()) };
}
