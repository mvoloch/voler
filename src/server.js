// Voler server. No framework: just Node's http module.
import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import { Store, extractUrl, extractUrls, suggest, STATUSES, STAGES, MAX_CONTENT } from "./store.js";
import { openApiSpec } from "./openapi.js";
import { savedMessage, suggestMessage, digestMessage } from "./whatsapp.js";
import { IMAGE_TYPES, MAX_IMAGE_BYTES } from "./vision.js";
import { MAX_FILE_BYTES, fileKind, filesDir, removeFile } from "./files.js";
import { handleEmail, allowedSenders, envSenders, setSenders, pendingEmails, resolvePending } from "./email.js";
import { createPipeline, publicLink } from "./pipeline.js";
import { createCurator } from "./curator.js";
import { createMcpHandler } from "./mcp.js";
import { t, UI_LANG } from "./i18n.js";
import { BRAIN_CLIENT, BRAIN_READERS, TIMEZONE } from "./config.js";
import { setApiKey, keySource, checkApiKey, getClient } from "./llm.js";
import { emit } from "./webhooks.js";
import { ACTION_TYPES, agentNames, listRequests, completeRequest } from "./actions.js";
import { connectNotion, createNotionTask } from "./notion.js";
import { taskMarkdown } from "./deepdive.js";
import { brainQueue, putReading, decide, markFiled, markUnfiled, markNudged, recentNudges } from "./brain.js";
import { hashPassword, verifyPassword, LoginLimiter, clientIp, MIN_PASSWORD } from "./auth.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(here, "..", "public");
const PORT = Number(process.env.PORT || 8080);
const DATA_FILE = process.env.DATA_FILE || path.join(here, "..", "data", "links.json");
const TOKEN = process.env.APP_TOKEN || "";
const GUIDANCE = process.env.CLASSIFIER_GUIDANCE || "";
const COOKIE = "voler_session";
// One key per assistant (e.g. "claude:abc...,chatgpt:def...,whatsapp:ghi..."). Revoke one without touching
// the others; saved links are tagged with the name of whoever saved them.
const CLIENT_TOKENS = (process.env.CLIENT_TOKENS || "")
  .split(",")
  .map((pair) => pair.trim().split(":"))
  .filter(([name, token]) => name && token && token.length >= 16)
  .map(([name, token]) => ({ name: name.trim().toLowerCase(), token: token.trim() }))
  .filter(({ name }) => name !== "owner");

if (TOKEN.length < 16) {
  console.error("Set APP_TOKEN to at least 16 characters (e.g. openssl rand -hex 24), or run ./setup.sh.");
  process.exit(1);
}

// A renamed brain client without its setting would silently become an ordinary assistant with wider access.
const BRAIN_ON = CLIENT_TOKENS.some((c) => c.name === BRAIN_CLIENT);
if (process.env.BRAIN_CLIENT?.trim() && BRAIN_CLIENT !== "brain" && !BRAIN_ON) {
  console.error(`BRAIN_CLIENT is "${BRAIN_CLIENT}", but CLIENT_TOKENS has no key of 16 or more characters with that name.`);
  process.exit(1);
}
console.log(BRAIN_ON ? `Brain triage on, client "${BRAIN_CLIENT}"` : "Brain triage off");

const store = await new Store(DATA_FILE).load();

// Secrets pasted in the UI live in a separate file (outside the exported data and links.json backups).
const SECRETS_FILE = path.join(path.dirname(DATA_FILE), "secrets.json");
async function loadSecrets() {
  try {
    return JSON.parse(await fs.readFile(SECRETS_FILE, "utf8"));
  } catch {
    return {};
  }
}
async function saveSecrets(data) {
  await fs.writeFile(SECRETS_FILE, JSON.stringify(data), { mode: 0o600 });
}
const secrets = await loadSecrets();
const limiter = new LoginLimiter();
if (secrets.anthropicKey) setApiKey(secrets.anthropicKey);
const pipeline = createPipeline(store, { guidance: GUIDANCE });
const curator = createCurator(store, pipeline, {
  intervalHours: Number(process.env.CURATOR_INTERVAL_HOURS || 168),
  autoArchiveDays: Number(process.env.AUTO_ARCHIVE_DAYS || 0),
});
const mcp = createMcpHandler(store, pipeline, { notionTask: (id, client, task) => notionTaskFor(id, client, task, process.env.PUBLIC_URL || "") });
const { saveLink, enrich } = pipeline;
// Browser session: an HMAC of the token, so changing APP_TOKEN signs out every session.
const SESSION_VALUE = crypto.createHmac("sha256", TOKEN).update("session-v1").digest("hex");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Device credentials (browser extension), obtained with the password at /api/device-token.
// Only their SHA-256 hash is stored in secrets.json. They can only list and save links and files (deviceAllowed),
// never use MCP, export, delete or change settings. The owner revokes each one in the More tab.
const DEVICE_PREFIX = "vd_";
const DEVICE_CLIENT = "chrome";
const sha256 = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");
function deviceFor(token) {
  if (!String(token).startsWith(DEVICE_PREFIX)) return null;
  const h = sha256(token);
  return (secrets.devices || []).find((d) => safeEqual(d.hash, h)) || null;
}
function deviceAllowed(method, pathname) {
  if (pathname === "/api/links") return method === "GET" || method === "POST";
  if (pathname === "/api/categories") return method === "GET";
  if (pathname === "/api/files" || pathname === "/api/ingest") return method === "POST";
  return false;
}

// Internal keys have a closed list of routes. Named assistants keep the usual route checks.
function clientAllowed(client, method, url) {
  const p = url.pathname;
  if (client === "email") return method === "POST" && p === "/api/email";
  if (client === "reader") {
    if (p === "/api/links") return method === "POST" || (method === "GET" && url.searchParams.get("readerQueue") === "1");
    return method === "POST" && /^\/api\/links\/[0-9a-f-]{36}\/reader$/.test(p);
  }
  if (client === BRAIN_CLIENT) {
    if (method === "GET") return p === "/api/brain/queue" || p === "/api/brain/nudges";
    if (method === "PUT") return /^\/api\/links\/[0-9a-f-]{36}\/brain$/.test(p);
    return method === "POST" && /^\/api\/links\/[0-9a-f-]{36}\/brain\/(decision|filed|unfiled|nudged)$/.test(p);
  }
  return true;
}

// Who is calling: "owner" (you), an assistant's name, or null.
function whoIs(req, pathname = "") {
  const byToken = (t) => {
    if (safeEqual(t, TOKEN)) return "owner";
    return CLIENT_TOKENS.find((c) => safeEqual(t, c.token))?.name ?? null;
  };
  const m = pathname.match(/^\/mcp\/([^/]+)$/);
  if (m) return byToken(decodeURIComponent(m[1]));
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ")) {
    const given = auth.slice(7);
    const device = deviceFor(given);
    if (device) {
      req.device = device;
      return DEVICE_CLIENT;
    }
    return byToken(given);
  }
  const cookies = Object.fromEntries(
    (req.headers.cookie || "").split(";").map((c) => c.trim().split("=")).filter((p) => p.length === 2),
  );
  const value = cookies[COOKIE];
  return value && safeEqual(value, SESSION_VALUE) ? "owner" : null;
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== "string" && !Buffer.isBuffer(body);
  res.writeHead(status, {
    "content-type": isJson ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

function redirect(res, location, headers = {}) {
  res.writeHead(303, { location, ...headers });
  res.end();
}

async function readRaw(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("request body too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody(req, limit = 64 * 1024) {
  const buf = await readRaw(req, limit);
  const type = req.headers["content-type"] || "";
  if (type.includes("multipart/form-data")) {
    // Node's built-in Request parses multipart without extra dependencies.
    const form = await new Request("http://local/", { method: "POST", headers: { "content-type": type }, body: buf }).formData();
    const out = {};
    out.files = [];
    for (const [k, v] of form) {
      if (typeof v === "string") out[k] = v;
      else if (v && v.size) {
        out[k] = { buffer: Buffer.from(await v.arrayBuffer()), type: v.type, name: v.name };
        out.files.push(out[k]);
      }
    }
    return out;
  }
  const raw = buf.toString("utf8");
  if (type.includes("application/json")) return raw ? JSON.parse(raw) : {};
  if (type.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(raw));
  return { text: raw };
}

const BIG = 12 * 1024 * 1024;
// Uploads (files and the share menu) may carry a file of up to MAX_FILE_MB, plus form overhead.
const UPLOAD = MAX_FILE_BYTES + 1024 * 1024;

// Shares that arrive before login: kept for 15 minutes and processed after signing in.
const pendingShares = new Map();
function stashShare(params) {
  const key = crypto.randomBytes(16).toString("hex");
  pendingShares.set(key, { params, at: Date.now() });
  for (const [k, v] of pendingShares) if (Date.now() - v.at > 15 * 60000) pendingShares.delete(k);
  return key;
}

async function handleShare(res, params) {
  // Files (Word, PDF, photos...) shared from the Android or Windows share menu.
  const files = (params.files || []).filter((f) => !(f === params.image && IMAGE_TYPES.includes(f.type) && f.buffer.length <= MAX_IMAGE_BYTES));
  if (files.length) {
    let last;
    for (const f of files) {
      if (f.buffer.length > MAX_FILE_BYTES) return redirect(res, "/?error=file-size");
      if (!fileKind(f.name, f.type)) return redirect(res, "/?error=file-type");
      last = await pipeline.saveFile({ buffer: f.buffer, name: f.name, mime: f.type, note: params.text || "", source: "share" });
    }
    return redirect(res, `/?saved=${last.link.id}${last.duplicate ? "&dup=1" : ""}&file=1`);
  }
  const image = params.image && params.image.buffer ? params.image : null;
  if (image) {
    if (!IMAGE_TYPES.includes(image.type)) return redirect(res, "/?error=image-type");
    if (image.buffer.length > MAX_IMAGE_BYTES) return redirect(res, "/?error=image-size");
    const text = [params.url, params.text].filter(Boolean).join(" ");
    const { link, duplicate } = await pipeline.saveImage({ buffer: image.buffer, mediaType: image.type, text, source: "share" });
    return redirect(res, `/?saved=${link.id}${duplicate ? "&dup=1" : ""}&screenshot=1`);
  }
  const link = extractUrl(params.url, params.text, params.title);
  if (!link) return redirect(res, "/?error=no-link");
  const sharedText = (params.text || "").replace(link, "").trim();
  const { link: saved, duplicate } = await saveLink({
    url: link,
    title: params.title && params.title !== link ? params.title : "",
    note: sharedText,
    source: "share",
  });
  return redirect(res, `/?saved=${saved.id}${duplicate ? "&dup=1" : ""}`);
}

// Scripts and styles are referenced with a content version (/app.js?v=abc123), rewritten here into
// every page and script. A CDN or browser that ignores our cache headers (Cloudflare's "Browser Cache
// TTL" does) still can't pair a new page with an old script: a changed file gets a new address.
const VERSIONED = ["app.js", "app.css", "styles.css", "i18n.js"];
const versions = new Map();
async function versionOf(file) {
  if (!versions.has(file)) {
    const data = await fs.readFile(path.join(PUBLIC_DIR, file)).catch(() => Buffer.from(""));
    versions.set(file, crypto.createHash("sha1").update(data).digest("hex").slice(0, 10));
  }
  return versions.get(file);
}
async function withVersions(text) {
  for (const f of VERSIONED) {
    if (text.includes(`"/${f}"`)) text = text.replaceAll(`"/${f}"`, `"/${f}?v=${await versionOf(f)}"`);
  }
  return text;
}

// Pages are always revalidated (ETag); versioned scripts and styles can be kept for a year.
async function serveStatic(res, file, req) {
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR)) return send(res, 404, "not found");
  try {
    let data = await fs.readFile(full);
    // Pages are written in English; <html lang> tells public/i18n.js which language to show.
    if (file.endsWith(".html")) data = data.toString("utf8").replace('<html lang="en">', `<html lang="${UI_LANG}">`);
    if (/\.(html|js)$/.test(file) && file !== "sw.js") data = await withVersions(data.toString("utf8"));
    if (file === "manifest.webmanifest") {
      const m = JSON.parse(data);
      data = JSON.stringify({ ...m, lang: UI_LANG, description: t.manifestDescription });
    }
    const etag = `"${crypto.createHash("sha1").update(data).digest("base64url").slice(0, 20)}"`;
    const versioned = VERSIONED.includes(file) && /[?&]v=/.test(req?.url || "");
    const cache = versioned ? "public, max-age=31536000, immutable" : /\.(png|svg)$/.test(file) ? "public, max-age=86400" : "no-cache";
    if (req?.headers["if-none-match"] === etag) {
      res.writeHead(304, { etag, "cache-control": cache });
      return res.end();
    }
    send(res, 200, data, {
      "content-type": MIME[path.extname(full)] || "application/octet-stream",
      "cache-control": cache,
      etag,
    });
  } catch {
    send(res, 404, "not found");
  }
}

// Downloads built into the image (see the Dockerfile): the browser extension and the Windows tools.
const DIST = path.join(here, "..", "dist");
const DOWNLOADS = {
  "/extension.zip": process.env.EXTENSION_ZIP || path.join(DIST, "voler-extension.zip"),
  "/windows.zip": process.env.WINDOWS_ZIP || path.join(DIST, "voler-windows.zip"),
};
async function serveDownload(res, p) {
  try {
    const data = await fs.readFile(DOWNLOADS[p]);
    send(res, 200, data, {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="${path.basename(DOWNLOADS[p])}"`,
      "cache-control": "no-cache",
    });
  } catch {
    send(res, 404, "Download not found. Build it with: npm run build:extension");
  }
}

// A Notion task for an item. The owner can always file one; an agent only for an item the owner
// handed to it (a pending request), so Notion access never goes beyond what was asked.
async function notionTaskFor(linkId, client, task = {}, base = "") {
  const l = store.get(linkId);
  if (!l) return { status: 404, error: "not found" };
  const request = (l.actions || []).filter((a) => a.type === "agent" && a.agent === client && a.status === "pending").at(-1);
  if (client !== "owner" && !request) return { status: 403, error: "only for items the owner sent to you" };
  if (!secrets.notionToken || !secrets.notion) return { status: 400, error: "Notion is not connected in Voler (More tab)", code: "no-notion" };
  const merged = mergeTask(l.deep?.task || {}, task);
  if (!merged.title) return { status: 400, error: "no task: make the action plan first, or send a title", code: "no-plan" };
  const project = String(task.project || l.deep?.applications?.[0]?.project || "");
  const volerUrl = base ? `${base.replace(/\/$/, "")}/#item=${l.id}` : "";
  try {
    const page = await createNotionTask(secrets.notionToken, secrets.notion, {
      title: merged.title,
      body: [taskMarkdown(merged), "", taskBackground(l, { project, client, request })].join("\n"),
      sourceUrl: l.url.startsWith("http") ? l.url : "",
      project,
      volerUrl,
    });
    const action = { id: crypto.randomBytes(6).toString("hex"), type: "notion", at: new Date().toISOString(), url: page.url, by: client };
    const fresh = store.get(linkId);
    const stage = fresh.stage === "analyzed" || (fresh.stage === "" && fresh.deep) ? "acting" : fresh.stage;
    await store.update(linkId, { actions: [...(fresh.actions || []), action].slice(-30), stage });
    return { status: 201, url: page.url, link: publicLink(store.get(linkId)) };
  } catch (err) {
    return { status: err.status === 401 || err.status === 404 ? 400 : 502, error: err.message };
  }
}

// What the caller sent wins field by field; the action plan fills the rest. A caller that sends only
// a title and body (older agents) gets the body as "what will be done", with the plan's why kept.
function mergeTask(plan, sent) {
  const str = (v, n) => String(v ?? "").trim().slice(0, n);
  const pick = (k, n) => str(sent[k], n) || str(plan[k], n);
  const steps = Array.isArray(sent.steps) && sent.steps.length ? sent.steps : plan.steps || [];
  const custom = !!str(sent.title, 200);
  return {
    title: pick("title", 200),
    why: pick("why", 1200),
    what: str(sent.what, 800) || str(sent.body, 2000) || (custom ? "" : str(plan.what, 800) || (!plan.why ? str(plan.body, 4000) : "")),
    steps: steps.map((x) => str(x, 300)).filter(Boolean).slice(0, 8),
    expected: pick("expected", 800),
    changes: pick("changes", 800),
    doneWhen: str(sent.done_when ?? sent.doneWhen, 400) || str(plan.doneWhen, 400),
  };
}

// Where the task came from, so it still makes sense weeks later without opening the item.
function taskBackground(l, { project, client, request }) {
  const L = t.taskLabels;
  const app = (l.deep?.applications || []).find((a) => a.project === project);
  const date = (s) => (s ? String(s).slice(0, 10) : "");
  const lines = [
    `### ${L.background}`,
    `- **${L.item}:** ${l.title || l.url}${l.file?.name && l.file.name !== l.title ? ` (${l.file.name})` : ""}`,
    l.createdAt && `- **${L.saved}:** ${date(l.createdAt)}${l.source ? ` · ${l.source}` : ""}`,
    l.note && `- **${L.note}:** ${l.note.replace(/\s+/g, " ").slice(0, 400)}`,
    l.analysis?.reason && `- **${L.triage}:** ${l.analysis.reason}`,
    app && `- **${L.project} ${app.project}:** ${app.whatChanges}`,
    ...(l.deep?.takeaways || []).slice(0, 3).map((x) => `- **${L.takeaways}:** ${x.point}`),
    request && `- **${L.requested} (${request.agent}, ${date(request.at)}):** ${String(request.instruction || "").replace(/\s+/g, " ").slice(0, 400) || "-"}`,
    `- **${L.by}:** ${client === "owner" ? "Voler" : client}`,
  ];
  return lines.filter(Boolean).join("\n");
}

// ---- Actions (rules in src/actions.js) ----
const AGENTS = () => agentNames(CLIENT_TOKENS);
const actionRequests = (client, status) => listRequests(store, client, status);
const completeAction = (linkId, actionId, client, body) => completeRequest(store, linkId, actionId, client, body);

// Assistants are always tagged with their own name; the owner may set any source.
function sourceFor(client, declared) {
  if (client !== "owner") return client;
  return String(declared || "api").toLowerCase().slice(0, 30);
}

function publicBase(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, "");
  const proto = req.headers["x-forwarded-proto"] || "http";
  return `${proto}://${req.headers["x-forwarded-host"] || req.headers.host}`;
}

function toMarkdown(links) {
  const byCat = new Map();
  for (const l of links) {
    if (!byCat.has(l.category)) byCat.set(l.category, []);
    byCat.get(l.category).push(l);
  }
  const out = [t.exportTitle(new Date().toISOString().slice(0, 10), links.length)];
  for (const [cat, items] of [...byCat].sort((a, b) => a[0].localeCompare(b[0]))) {
    out.push(`\n## ${cat} (${items.length})\n`);
    for (const l of items) {
      const box = l.status === "unread" ? "[ ]" : "[x]";
      const tags = l.tags?.length ? ` ${l.tags.map((t) => `#${t.replace(/\s+/g, "-")}`).join(" ")}` : "";
      const sub = l.subtopic ? ` _(${l.subtopic})_` : "";
      out.push(`- ${box} [${l.title.replace(/[[\]]/g, "")}](${l.url})${sub}${tags}${l.summary ? `\n  ${l.summary}` : ""}`);
    }
  }
  return out.join("\n") + "\n";
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const p = url.pathname;

    // Public files (needed to install the app and for the login screen).
    // HEAD is answered like GET (Node drops the body), so link checkers and curl -I see the real headers.
    const isGet = req.method === "GET" || req.method === "HEAD";
    if (isGet && ["/manifest.webmanifest", "/sw.js", "/icon.svg", "/icon-192.png", "/icon-512.png", "/styles.css", "/app.css", "/login.html", "/install.html", "/projects.html", "/i18n.js"].includes(p)) {
      return serveStatic(res, p.slice(1), req);
    }
    if (p === "/healthz") return send(res, 200, { ok: true });
    // Old Portuguese page names, kept for installed apps and bookmarks.
    const OLD_PAGES = { "/instalar.html": "/install.html", "/projetos.html": "/projects.html", "/agente.html": "/agent.html" };
    if (OLD_PAGES[p]) return redirect(res, OLD_PAGES[p] + url.search);
    // Public: the UI needs the language before login.
    if (p === "/api/config") return send(res, 200, { lang: UI_LANG, name: "Voler", ...(whoIs(req) === "owner" ? { timeZone: TIMEZONE, brain: BRAIN_ON } : {}) });

    // The extension trades the password for its own revocable credential. Same attempt limit as login.
    if (p === "/api/device-token" && req.method === "POST") {
      const body = await readBody(req);
      const ip = clientIp(req);
      if (limiter.blocked(ip)) return send(res, 429, { error: "too many wrong attempts, wait 15 minutes", code: "locked" });
      const given = String(body.password || "");
      if (!secrets.passwordHash) {
        return send(res, 409, { error: "no password set yet: create one in Voler's More tab", code: "no-password" });
      }
      const ok = given.length >= MIN_PASSWORD && verifyPassword(given, secrets.passwordHash);
      if (!ok) {
        limiter.fail(ip);
        console.error(`extension password rejected from ${ip}`);
        return send(res, 401, { error: "wrong password", code: "wrong-password" });
      }
      limiter.success(ip);
      const token = DEVICE_PREFIX + crypto.randomBytes(32).toString("base64url");
      const device = {
        id: crypto.randomBytes(6).toString("hex"),
        name: String(body.name || "Browser extension").replace(/[\u0000-\u001f]/g, "").slice(0, 60),
        hash: sha256(token),
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
      };
      secrets.devices = [...(secrets.devices || []), device].slice(-50);
      await saveSecrets(secrets);
      return send(res, 201, { token, id: device.id, name: device.name });
    }

    if (DOWNLOADS[p] && isGet) return serveDownload(res, p);

    if (p === "/login" && req.method === "POST") {
      const body = await readBody(req);
      const ip = clientIp(req);
      const lock = limiter.blocked(ip);
      if (lock) return redirect(res, `/login.html?error=locked`);
      const given = String(body.token || "");
      // Accepts the long key or the password set in the More tab.
      const ok = safeEqual(given, TOKEN) || (secrets.passwordHash && given.length >= MIN_PASSWORD && verifyPassword(given, secrets.passwordHash));
      if (!ok) {
        limiter.fail(ip);
        console.error(`login rejected from ${ip}`);
        return redirect(res, "/login.html?error=1");
      }
      limiter.success(ip);
      const secure = req.headers["x-forwarded-proto"] === "https" || process.env.COOKIE_SECURE === "1";
      return redirect(res, body.next && body.next.startsWith("/") && !body.next.startsWith("//") ? body.next : "/", {
        "set-cookie": `${COOKIE}=${SESSION_VALUE}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure ? "; Secure" : ""}`,
      });
    }

    if (p === "/openapi.json") return send(res, 200, openApiSpec(publicBase(req)));

    const client = whoIs(req, p);
    if (!client) {
      if (p.startsWith("/api/") || p.startsWith("/mcp")) return send(res, 401, { error: "unauthorized" });
      if (p === "/share" && req.method === "POST") {
        const key = stashShare(await readBody(req, UPLOAD));
        return redirect(res, `/login.html?next=${encodeURIComponent(`/share/resume?k=${key}`)}`);
      }
      return redirect(res, `/login.html?next=${encodeURIComponent(req.url)}`);
    }

    if (req.device) {
      if (!deviceAllowed(req.method, p)) return send(res, 403, { error: "this credential can only list and save links and files" });
      const now = Date.now();
      if (!req.device.lastUsedAt || now - Date.parse(req.device.lastUsedAt) > 3600000) {
        req.device.lastUsedAt = new Date(now).toISOString();
        saveSecrets(secrets).catch(() => {});
      }
    }

    if (!clientAllowed(client, req.method, url)) return send(res, 403, { error: "not allowed" });

    // Destructive or costly actions: owner only.
    const ownerOnly =
      (req.method === "DELETE") ||
      p === "/api/curator/run" ||
      /^\/api\/journal\//.test(p) ||
      p.startsWith("/export");
    if (ownerOnly && client !== "owner") return send(res, 403, { error: "only the owner can do this" });

    // MCP for other agents: /mcp with a Bearer header, or /mcp/<key> for clients that cannot send headers.
    if (p === "/mcp" || p.startsWith("/mcp/")) {
      const body = req.method === "POST" ? await readBody(req, 1024 * 1024) : undefined;
      return mcp(req, res, body, client);
    }

    // Android share-menu target (Web Share Target): a link, text or a screenshot.
    if (p === "/share") {
      const params = req.method === "POST" ? await readBody(req, UPLOAD) : Object.fromEntries(url.searchParams);
      return handleShare(res, params);
    }
    if (p === "/share/resume") {
      const item = pendingShares.get(url.searchParams.get("k") || "");
      if (!item) return redirect(res, "/?error=expired");
      pendingShares.delete(url.searchParams.get("k"));
      return handleShare(res, item.params);
    }

    // Files: multipart "file" fields (one or more), or the raw file as the body with ?name=.
    // Used by the Windows "Send to" and clipboard scripts, and by other assistants.
    if (p === "/api/files" && req.method === "POST") {
      const type = req.headers["content-type"] || "";
      let files, note = "";
      if (type.includes("multipart/form-data")) {
        const body = await readBody(req, UPLOAD);
        files = body.files;
        note = body.note || "";
      } else {
        const buffer = await readRaw(req, UPLOAD);
        files = buffer.length ? [{ buffer, name: url.searchParams.get("name") || "", type }] : [];
        note = url.searchParams.get("note") || "";
      }
      if (!files.length) return send(res, 400, { error: "no file in the request" });
      const saved = [];
      for (const f of files) {
        if (f.buffer.length > MAX_FILE_BYTES) return send(res, 413, { error: `file larger than ${MAX_FILE_BYTES / 1048576} MB`, code: "file-size" });
        if (!fileKind(f.name, f.type)) return send(res, 415, { error: `file type not accepted: ${f.name || f.type}`, code: "file-type" });
        const r = await pipeline.saveFile({ buffer: f.buffer, name: f.name, mime: f.type, note, source: sourceFor(client, url.searchParams.get("source")) });
        saved.push({ id: r.link.id, title: r.link.title, file: r.link.file?.name, duplicate: r.duplicate });
      }
      return send(res, 201, { saved, message: savedMessage(saved.map((x) => ({ link: store.get(x.id), duplicate: x.duplicate }))) });
    }

    // Mail forwarded by an email-routing service (see email-worker/). Raw message as the body.
    if (p === "/api/email" && req.method === "POST") {
      if (req.device) return send(res, 403, { error: "not allowed" });
      const raw = await readRaw(req, UPLOAD * 1.4);
      const r = await handleEmail(raw, { pipeline, store, dir: filesDir(DATA_FILE), source: sourceFor(client, "email"), envelopeFrom: req.headers["x-envelope-from"] || "" });
      return send(res, r.status, r);
    }

    // Who may email Voler (More tab), and mail from unknown senders waiting for your OK.
    if (p === "/api/email-senders") {
      if (client !== "owner") return send(res, 403, { error: "only the owner can do this" });
      if (req.method === "PUT") await setSenders(store, (await readBody(req)).senders || []);
      return send(res, 200, { address: process.env.EMAIL_ADDRESS || "", senders: store.meta.emailSenders || [], fixed: envSenders(), pending: pendingEmails(store) });
    }
    const pe = p.match(/^\/api\/email-senders\/pending\/([0-9a-f]{16})$/);
    if (pe && req.method === "POST") {
      if (client !== "owner") return send(res, 403, { error: "only the owner can do this" });
      const body = await readBody(req);
      const r = await resolvePending(store, filesDir(DATA_FILE), pe[1], body.approve === true, pipeline);
      if (r.status >= 400 && r.status !== 422) return send(res, r.status, r);
      return send(res, 200, { senders: allowedSenders(store), pending: pendingEmails(store), result: r });
    }

    // The original file, for the owner only.
    const fm = p.match(/^\/files\/([0-9a-f-]{36})$/);
    if (fm && isGet) {
      if (client !== "owner") return send(res, 403, { error: "only the owner can do this" });
      const l = store.get(fm[1]);
      if (!l?.file?.stored) return send(res, 404, { error: "not found" });
      try {
        const data = await fs.readFile(path.join(filesDir(DATA_FILE), l.file.stored));
        const inline = /^(application\/pdf|image\/|text\/plain)/.test(l.file.type);
        return send(res, 200, data, {
          "content-type": l.file.type,
          "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(l.file.name)}`,
          "cache-control": "private, no-store",
          "content-security-policy": "sandbox",
        });
      } catch {
        return send(res, 404, { error: "file missing on the server" });
      }
    }

    if (p === "/api/links" && req.method === "POST") {
      const body = await readBody(req, 1024 * 1024);
      if (body.captureStatus !== undefined) {
        if (req.device || !["owner", "reader"].includes(client)) return send(res, 403, { error: "not allowed" });
        if (body.captureStatus !== "partial") return send(res, 400, { error: "invalid captureStatus" });
      }
      const link = extractUrl(body.url, body.text);
      if (!link) return send(res, 400, { error: "no link found" });
      // "content" is the page text sent by someone already logged in (the browser extension).
      const result = await saveLink({
        url: link, title: body.title, note: body.note, content: body.content, source: sourceFor(client, body.source),
        captureStatus: body.captureStatus, readerCapture: client === "reader" && !req.device,
      });
      return send(res, result.duplicate ? 200 : 201, { link: publicLink(result.link), duplicate: result.duplicate, completed: Boolean(result.completed) });
    }

    if (p === "/api/projects" && req.method === "GET") return send(res, 200, { projects: store.projects });
    if (p === "/api/projects" && req.method === "PUT") {
      if (client !== "owner") return send(res, 403, { error: "only the owner can do this" });
      const body = await readBody(req);
      if (!Array.isArray(body.projects)) return send(res, 400, { error: "send {projects: [...]}" });
      const seen = new Set();
      store.projects = body.projects
        .map((x) => ({ name: String(x.name || "").trim().slice(0, 60), description: String(x.description || "").trim().slice(0, 400), active: x.active !== false }))
        .filter((x) => x.name && !seen.has(x.name) && seen.add(x.name))
        .slice(0, 30);
      await store.save();
      return send(res, 200, { projects: store.projects });
    }
    if (p === "/api/projects/reanalyze" && req.method === "POST") {
      if (client !== "owner") return send(res, 403, { error: "only the owner can do this" });
      const body = await readBody(req).catch(() => ({}));
      const targets = store.links.filter((l) => l.status === "unread").slice(0, Math.min(Number(body.limit) || 20, 100));
      (async () => { for (const l of targets) await pipeline.reanalyze(l.id).catch(() => {}); })();
      return send(res, 202, { queued: targets.length });
    }

    // Takes free text (e.g. a WhatsApp message) and saves every link in it.
    if (p === "/api/ingest" && req.method === "POST") {
      const body = await readBody(req, BIG);
      // Screenshot sent as base64 (e.g. the iPhone Shortcut).
      if (body.image) {
        const buffer = Buffer.from(String(body.image), "base64");
        const mediaType = body.mediaType || "image/png";
        if (!IMAGE_TYPES.includes(mediaType)) return send(res, 400, { error: "image type not accepted" });
        if (buffer.length > MAX_IMAGE_BYTES) return send(res, 413, { error: "image larger than 5 MB" });
        const r = await pipeline.saveImage({ buffer, mediaType, text: body.text, note: body.note, source: sourceFor(client, body.source) });
        if (body.wait) await Promise.race([r.ready, new Promise((ok) => setTimeout(ok, 30000))]);
        const link = store.get(r.link.id) || r.link;
        return send(res, 201, { saved: [{ id: link.id, url: link.url, title: link.title, duplicate: r.duplicate }], message: savedMessage([{ link, duplicate: r.duplicate }]) });
      }
      const urls = extractUrls(body.text);
      if (!urls.length) return send(res, 200, { saved: [], message: savedMessage([]) });
      let note = String(body.text || "");
      for (const u of urls) note = note.replace(u, " ");
      note = [body.note, note.replace(/\s+/g, " ").trim()].filter(Boolean).join("\n").slice(0, 1000);
      const results = [];
      for (const url of urls) results.push(await saveLink({ url, note, source: sourceFor(client, body.source) }));
      // With "wait", wait up to 25 s for classification so the reply already includes the topic.
      if (body.wait) {
        const timeout = new Promise((r) => setTimeout(r, 25000));
        await Promise.race([Promise.all(results.map((r) => r.ready).filter(Boolean)), timeout]);
      }
      const items = results.map((r) => ({ link: store.get(r.link.id) || r.link, duplicate: r.duplicate }));
      return send(res, 201, {
        saved: items.map(({ link, duplicate }) => ({
          id: link.id, url: link.url, title: link.title, category: link.category, subtopic: link.subtopic,
          readingMinutes: link.readingMinutes, classified: link.classifiedBy !== "pending", duplicate,
          verdict: link.analysis?.verdict || null, priority: link.analysis?.priority || null,
        })),
        message: savedMessage(items),
      });
    }

    if (p === "/api/suggest" && req.method === "GET") {
      const links = suggest(store.links, {
        minutes: Number(url.searchParams.get("minutes")) || 0,
        category: url.searchParams.get("category") || "",
        limit: Math.min(Number(url.searchParams.get("limit")) || 5, 20),
      });
      const minutes = Number(url.searchParams.get("minutes")) || 0;
      return send(res, 200, { links: links.map(publicLink), message: suggestMessage(links, minutes) });
    }

    if (p === "/api/links" && req.method === "GET") {
      // The limit only applies to the ordinary unread backlog, never to explicit requests.
      if (client === "reader" && url.searchParams.get("readerQueue") === "1") {
        const pending = store.query({ needsContent: true });
        const requested = pending.filter((l) => l.rereadRequestedAt);
        const ordinary = pending.filter((l) => !l.rereadRequestedAt && l.status === "unread").slice(0, 30);
        return send(res, 200, { links: [...requested, ...ordinary].map(publicLink) });
      }
      const f = {};
      for (const k of ["category", "subtopic", "status", "q", "type", "intent", "timeliness", "length", "tag", "source", "project", "verdict", "needsContent", "from", "to", "dateField", "sort", "stage", "brain"]) {
        const v = url.searchParams.get(k);
        if (v) f[k] = v;
      }
      const links = store.query(f);
      // Filter counts consider topic and status, not the secondary filters themselves.
      const base = store.query({ category: f.category, subtopic: f.subtopic, status: f.status, q: f.q });
      const limit = Math.min(Number(url.searchParams.get("limit")) || 500, 2000);
      return send(res, 200, { total: links.length, links: links.slice(0, limit).map(publicLink), facets: store.facets(base) });
    }

    // The reader reports when a site asked for login or verification, so the UI can explain.
    // Action plan (deep dive): runs in the background; the item shows deepStatus "running" meanwhile.
    const dd = p.match(/^\/api\/links\/([0-9a-f-]{36})\/deep$/);
    if (dd && req.method === "POST") {
      if (req.device) return send(res, 403, { error: "not allowed" });
      const l = store.get(dd[1]);
      if (!l) return send(res, 404, { error: "not found" });
      if (!getClient()) return send(res, 400, { error: "no Claude API key: add one in More", code: "no-key" });
      pipeline.runDeepDive(l.id).catch((err) => console.error("deep dive failed", err.message));
      return send(res, 202, { deepStatus: "running" });
    }

    // Notion task database (More tab). The token is kept in secrets.json and never sent back.
    if (p === "/api/notion") {
      if (client !== "owner") return send(res, 403, { error: "only the owner can do this" });
      if (req.method === "PUT") {
        const body = await readBody(req);
        const token = String(body.token || "").trim() || secrets.notionToken || "";
        if (!body.database && !body.token) {
          delete secrets.notionToken;
          delete secrets.notion;
        } else {
          if (!token) return send(res, 400, { error: "paste the Notion integration token" });
          try {
            secrets.notion = await connectNotion(token, body.database || secrets.notion?.databaseId);
            secrets.notionToken = token;
          } catch (err) {
            return send(res, 400, { error: err.message });
          }
        }
        await saveSecrets(secrets);
      }
      const n = secrets.notion;
      return send(res, 200, n && secrets.notionToken ? { connected: true, title: n.title, url: n.url, fields: n.map } : { connected: false });
    }
    const nt = p.match(/^\/api\/links\/([0-9a-f-]{36})\/notion$/);
    if (nt && req.method === "POST") {
      if (req.device) return send(res, 403, { error: "not allowed" });
      const body = await readBody(req).catch(() => ({}));
      const r = await notionTaskFor(nt[1], client, body, publicBase(req));
      return send(res, r.status, r);
    }

    // Actions taken on an item (shared, sent to an AI, task filed, handed to an agent).
    const ac = p.match(/^\/api\/links\/([0-9a-f-]{36})\/actions$/);
    if (ac && req.method === "POST") {
      if (client !== "owner") return send(res, 403, { error: "only the owner can do this" });
      const l = store.get(ac[1]);
      if (!l) return send(res, 404, { error: "not found" });
      const body = await readBody(req);
      if (!ACTION_TYPES.includes(body.type)) return send(res, 400, { error: "unknown action type" });
      const action = { id: crypto.randomBytes(6).toString("hex"), type: body.type, at: new Date().toISOString(), note: String(body.note || "").slice(0, 500) };
      if (body.type === "agent") {
        if (!AGENTS().includes(body.agent)) return send(res, 400, { error: "unknown agent" });
        Object.assign(action, { agent: body.agent, instruction: String(body.instruction || "").slice(0, 4000), status: "pending" });
      }
      // Without a plan, the action is recorded and the stage stays: only an item with a plan moves to "in progress".
      const stage = l.stage === "analyzed" || (l.stage === "" && l.deep) ? "acting" : l.stage;
      await store.update(l.id, { actions: [...(l.actions || []), action].slice(-30), stage });
      // Agents learn about requests by webhook, or by asking (MCP list_action_requests, GET /api/actions).
      if (action.type === "agent") emit("action.requested", { action, link: publicLink(store.get(l.id)) });
      return send(res, 201, { action, link: publicLink(store.get(l.id)) });
    }

    // An agent reports back on a request: done (with a result) or declined.
    const acDone = p.match(/^\/api\/links\/([0-9a-f-]{36})\/actions\/([0-9a-f]{12})$/);
    if (acDone && req.method === "POST") {
      if (req.device) return send(res, 403, { error: "not allowed" });
      const body = await readBody(req);
      const r = await completeAction(acDone[1], acDone[2], client, body);
      return send(res, r.status, r);
    }
    if (p === "/api/actions" && req.method === "GET") {
      if (req.device) return send(res, 403, { error: "not allowed" });
      return send(res, 200, { requests: actionRequests(client, url.searchParams.get("status") || "pending") });
    }
    if (p === "/api/agents" && req.method === "GET") return send(res, 200, { agents: AGENTS() });

    // Brain triage: the Brain key (BRAIN_CLIENT) reads and files; only the owner decides.
    const brainKey = client === "owner" || client === BRAIN_CLIENT;
    if (p === "/api/brain/nudges" && req.method === "GET") {
      if (req.device || (!brainKey && !BRAIN_READERS.includes(client))) return send(res, 403, { error: "not allowed" });
      return send(res, 200, { nudges: recentNudges(store, url.searchParams.get("days")) });
    }
    if (p === "/api/brain/queue" && req.method === "GET") {
      if (req.device || !brainKey) return send(res, 403, { error: "only the owner or the Brain can do this" });
      return send(res, 200, brainQueue(store, url.searchParams.get("limit")));
    }
    const br = p.match(/^\/api\/links\/([0-9a-f-]{36})\/(brain|brain\/decision|brain\/filed|brain\/unfiled|brain\/nudged|text)$/);
    if (br) {
      const [, id, what] = br;
      const isDecision = what === "brain/decision" && req.method === "POST";
      const isOther = (what === "brain" && req.method === "PUT") || (["brain/filed", "brain/unfiled", "brain/nudged"].includes(what) && req.method === "POST") || (what === "text" && req.method === "POST");
      if (isDecision || isOther) {
        if (req.device || !brainKey) {
          return send(res, 403, { error: "only the owner or the Brain can do this" });
        }
        if (!store.get(id)) return send(res, 404, { error: "not found" });
        if (what === "text") {
          const r = await pipeline.refreshPageText(id);
          return send(res, 200, { ok: true, chars: r?.chars ?? 0 });
        }
        const body = await readBody(req);
        if (what === "brain/nudged") {
          const r = await markNudged(store, id, body);
          return send(res, r.status, r.error ? { error: r.error } : { brain: r.brain, unchanged: r.unchanged });
        }
        const handler = { brain: putReading, "brain/decision": decide, "brain/filed": markFiled, "brain/unfiled": markUnfiled }[what];
        const r = await handler(store, id, body, client);
        return send(res, r.status, r.error ? { error: r.error } : { brain: r.brain, link: publicLink(r.link) });
      }
    }

    const rd = p.match(/^\/api\/links\/([0-9a-f-]{36})\/reader$/);
    if (rd && req.method === "POST") {
      // A capture status blocks automatic discard, so only the owner and the reader set it.
      if (!["owner", "reader"].includes(client)) return send(res, 403, { error: "not allowed" });
      const body = await readBody(req);
      const link = store.get(rd[1]);
      if (!link) return send(res, 404, { error: "not found" });
      const status = ["login", "verification", "no-text", "partial"].includes(body.status) ? body.status : "error";
      // Only the owner can accept a partial capture or request a reread.
      if (link.readerStatus?.status === "partial" && status !== "partial") return send(res, 200, { ok: true });
      const patch = { readerStatus: { status, at: new Date().toISOString() } };
      // Keep the caption even below the normal completion threshold, without completing the item.
      if (status === "partial" && typeof body.content === "string" && !req.device && ["owner", "reader"].includes(client)) {
        const content = body.content.trim().slice(0, MAX_CONTENT);
        if (content.length > (link.content || "").length) patch.content = content;
      }
      await store.update(rd[1], patch);
      return send(res, 200, { ok: true });
    }
    const an = p.match(/^\/api\/links\/([0-9a-f-]{36})\/analyze$/);
    if (an && req.method === "POST") {
      if (!store.get(an[1])) return send(res, 404, { error: "not found" });
      const analysis = await pipeline.reanalyze(an[1]);
      return analysis ? send(res, 200, { link: publicLink(store.get(an[1])) }) : send(res, 503, { error: "analysis unavailable (no Claude API key, or an error)" });
    }
    const m = p.match(/^\/api\/links\/([0-9a-f-]{36})(\/reclassify)?$/);
    if (m) {
      const [, id, reclassify] = m;
      if (!store.get(id)) return send(res, 404, { error: "not found" });
      if (req.method === "GET" && !reclassify) {
        const l = store.get(id);
        return send(res, 200, { link: { ...publicLink(l), content: l.content, pageText: l.pageText } });
      }
      if (reclassify && req.method === "POST") {
        await store.update(id, { classifiedBy: "pending", locked: false });
        await enrich(id, { force: true });
        return send(res, 200, { link: publicLink(store.get(id)) });
      }
      if (req.method === "PATCH") {
        const body = await readBody(req);
        if (body.status && !STATUSES.includes(body.status)) return send(res, 400, { error: "invalid status" });
        const patch = {};
        for (const k of ["status", "note", "title", "tags", "contentType", "intent", "timeliness", "locked"]) {
          if (body[k] !== undefined) patch[k] = body[k];
        }
        if (body.stage !== undefined) {
          if (!STAGES.includes(body.stage)) return send(res, 400, { error: "invalid stage" });
          patch.stage = body.stage;
        }
        if (body.acceptCapture !== undefined) {
          if (req.device || client !== "owner") return send(res, 403, { error: "only the owner can do this" });
          if (body.acceptCapture !== true || body.needsContent !== undefined) return send(res, 400, { error: "send acceptCapture: true without needsContent" });
          // Partial capture, or a reread that is still waiting while some text is already saved.
          const cur = store.get(id);
          const stuck = cur.needsContent && cur.rereadRequestedAt && Boolean((cur.content || "").trim());
          if (cur.readerStatus?.status !== "partial" && !stuck) return send(res, 409, { error: "capture is no longer partial" });
          patch.captureAcceptedAt = new Date().toISOString();
          patch.readerStatus = null;
          patch.needsContent = false;
          patch.rereadRequestedAt = null;
        }
        // The owner marks an item as needing its text again: the reader picks it up.
        if (body.needsContent !== undefined) {
          if (client !== "owner") return send(res, 403, { error: "only the owner can do this" });
          if (typeof body.needsContent !== "boolean") return send(res, 400, { error: "needsContent must be true or false" });
          patch.needsContent = body.needsContent;
          if (body.needsContent) {
            patch.readerStatus = null;
            patch.rereadRequestedAt = new Date().toISOString();
          } else {
            patch.rereadRequestedAt = null;
          }
        }
        if (typeof body.outcome === "string") patch.outcome = body.outcome.trim().slice(0, 1000);
        // Choosing a topic by hand locks the link: the curator agent leaves it alone.
        if (typeof body.category === "string") {
          patch.category = body.category.trim().slice(0, 40) || t.other;
          patch.subtopic = typeof body.subtopic === "string" ? body.subtopic.trim().slice(0, 40) : "";
          patch.classifiedBy = "manual";
          patch.locked = true;
        } else if (typeof body.subtopic === "string") {
          patch.subtopic = body.subtopic.trim().slice(0, 40);
          patch.locked = true;
        }
        return send(res, 200, { link: publicLink(await store.update(id, patch)) });
      }
      if (req.method === "DELETE") {
        const stored = store.get(id)?.file?.stored;
        const deleted = await store.remove(id);
        if (deleted && stored) await removeFile(filesDir(DATA_FILE), stored);
        return send(res, 200, { deleted });
      }
    }

    if (p === "/api/categories") return send(res, 200, { categories: store.categories() });

    if (p === "/api/password") {
      if (client !== "owner") return send(res, 403, { error: "only the owner can do this" });
      if (req.method === "PUT") {
        const body = await readBody(req);
        const pw = String(body.password || "");
        if (pw.length < MIN_PASSWORD) return send(res, 400, { error: `use at least ${MIN_PASSWORD} characters` });
        if (safeEqual(pw, TOKEN)) return send(res, 400, { error: "the password cannot be the same as the long key" });
        secrets.passwordHash = hashPassword(pw);
        await saveSecrets(secrets);
      } else if (req.method === "DELETE") {
        delete secrets.passwordHash;
        await saveSecrets(secrets);
      }
      return send(res, 200, { hasPassword: Boolean(secrets.passwordHash) });
    }

    if (p === "/api/devices" && req.method === "GET") {
      if (client !== "owner") return send(res, 403, { error: "only the owner can do this" });
      const devices = (secrets.devices || []).map(({ hash, ...d }) => d);
      return send(res, 200, { devices });
    }
    const devMatch = p.match(/^\/api\/devices\/([a-f0-9]{12})$/);
    if (devMatch && req.method === "DELETE") {
      const before = (secrets.devices || []).length;
      secrets.devices = (secrets.devices || []).filter((d) => d.id !== devMatch[1]);
      await saveSecrets(secrets);
      return send(res, 200, { revoked: before !== secrets.devices.length });
    }

    if (p === "/api/settings") {
      if (client !== "owner") return send(res, 403, { error: "only the owner can do this" });
      if (req.method === "PUT") {
        const body = await readBody(req);
        const key = String(body.anthropicKey || "").trim();
        if (!key) {
          delete secrets.anthropicKey;
          setApiKey(null);
        } else {
          const check = await checkApiKey(key);
          if (!check.ok) return send(res, 400, { error: check.error });
          secrets.anthropicKey = key;
          setApiKey(key);
        }
        await saveSecrets(secrets);
      }
      const k = secrets.anthropicKey || process.env.ANTHROPIC_API_KEY || "";
      return send(res, 200, { keySource: keySource(), keyHint: k ? `${k.slice(0, 7)}…${k.slice(-4)}` : "" });
    }

    if (p === "/api/curator" && req.method === "GET") {
      return send(res, 200, {
        running: curator.isRunning(),
        lastRun: store.meta.lastCuratorRun || null,
        journal: store.journal.slice(0, Number(url.searchParams.get("limit")) || 50),
      });
    }
    if (p === "/api/curator/run" && req.method === "POST") {
      const body = await readBody(req).catch(() => ({}));
      curator.run({ reason: "manual", forceDigest: Boolean(body.digest) }).catch((err) => console.error("curator:", err.message));
      return send(res, 202, { started: true });
    }
    const undo = p.match(/^\/api\/journal\/([0-9a-f-]{36})\/undo$/);
    if (undo && req.method === "POST") {
      const entry = await store.undo(undo[1]);
      return entry ? send(res, 200, { entry }) : send(res, 404, { error: "not found or already undone" });
    }
    if (p === "/api/digests") return send(res, 200, { digests: store.digests });
    if (p === "/api/digests/latest") {
      return send(res, 200, { digest: store.digests[0] || null, message: digestMessage(store.digests[0], publicBase(req)) });
    }

    if (p === "/export.md") {
      return send(res, 200, toMarkdown(store.query({})), {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": 'attachment; filename="voler.md"',
      });
    }
    if (p === "/export.json") return send(res, 200, { links: store.links.map(publicLink), taxonomy: store.taxonomy, digests: store.digests });

    if (isGet && (p === "/" || p === "/index.html")) return serveStatic(res, "index.html", req);
    if (isGet && p === "/app.js") return serveStatic(res, "app.js", req);
    if (isGet && p === "/agent.html") return serveStatic(res, "agent.html", req);

    return send(res, 404, { error: "not found" });
  } catch (err) {
    const status = err.status || (err instanceof SyntaxError ? 400 : 500);
    if (status === 500) console.error(err);
    return send(res, status, { error: status === 500 ? "internal error" : err.message });
  }
});

if (process.env.CURATOR_DISABLED !== "1") curator.schedule();
server.listen(PORT, () => console.log(`Voler on http://localhost:${server.address().port} (${store.links.length} links)`));
