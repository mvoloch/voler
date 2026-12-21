// Voler reader. Runs next to the server (optional) and completes the text of links the server
// could not read because they need a login (LinkedIn, X, Instagram, Reddit, paywalled sites).
//
// How it works: every INTERVAL minutes it asks the server which links have no text, opens each
// one in a browser with a persistent profile (where you logged in once), extracts the text and
// sends it back. The browser is open only during a round.
//
// Modes:
//   node reader.js          continuous loop (default)
//   node reader.js once     one round, then exit
//   node reader.js login    open the browser with a screen (via noVNC) so you can log in to sites
import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { captureRequest, missingPartial, looksBlocked, hasUnreadCarousel, pickOutbound, canVisit, countVisit, shouldTry, noteAttempt, netscapeCookies, cookieDomains, withTranscript } from "./extract.js";

const SERVER = (process.env.VOLER_URL || "http://voler:8080").replace(/\/$/, "");
const TOKEN = process.env.READER_TOKEN || "";
const PROFILE = process.env.PROFILE_DIR || "/profile";
const STATE_FILE = path.join(process.env.STATE_DIR || "/state", "reader.json");
const INTERVAL_MIN = Number(process.env.INTERVAL_MINUTES || 10);
const PER_SITE_PER_DAY = Number(process.env.PER_SITE_PER_DAY || 0);
const TRANSCRIBER_URL = (process.env.TRANSCRIBER_URL || "").replace(/\/$/, "");
const CDP_URL = process.env.READER_CDP_URL || ""; // attach to an existing Chrome instead of launching one
const [PAUSE_MIN, PAUSE_MAX] = (process.env.READER_PAUSE_SECONDS || "20-60").split("-").map(Number);
const LOGIN_PAGES = (process.env.LOGIN_PAGES ||
  "https://www.linkedin.com/login,https://x.com/login,https://www.instagram.com/accounts/login/,https://www.reddit.com/login/").split(",");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => min + Math.random() * (max - min);
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function loadState() {
  try {
    return JSON.parse(await fs.readFile(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}
async function saveState(s) {
  await fs.mkdir(path.dirname(STATE_FILE), { recursive: true });
  await fs.writeFile(STATE_FILE, JSON.stringify(s));
}

async function api(p, opts = {}) {
  const res = await fetch(`${SERVER}${p}`, {
    ...opts,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...(opts.headers || {}) },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`${p}: HTTP ${res.status}`);
  return res.json();
}

export function browserOptions(env, headless = true) {
  return {
    headless,
    viewport: { width: 1280, height: 900 },
    locale: env.APP_LANG === "pt-BR" ? "pt-BR" : "en-US",
    args: ["--disable-dev-shm-usage"],
    // No bypass: the browser never talks to voler or transcriber (that is Node fetch), so a third-party
    // link to an internal service name also goes through the proxy and is refused there.
    ...(env.EGRESS_PROXY && { proxy: { server: env.EGRESS_PROXY } }),
  };
}

async function openBrowser({ headless }) {
  const { chromium } = await import("playwright");
  if (CDP_URL) {
    const browser = await chromium.connectOverCDP(CDP_URL);
    const context = browser.contexts()[0] || (await browser.newContext());
    // Closing only disconnects: the Chrome belongs to someone else.
    return { context, close: () => browser.close().catch(() => {}) };
  }
  const context = await chromium.launchPersistentContext(PROFILE, browserOptions(process.env, headless));
  return { context, close: () => context.close() };
}

// Social posts cut the caption at "… more" / "see more": open it, as a reader would, before taking the text.
const MORE = /^\s*(…|\.\.\.)?\s*(more|see more|mais|ver mais|mostrar mais)\s*$/i;
async function expandCaption(page) {
  const more = page.locator("button, [role=button], span").filter({ hasText: MORE });
  const n = Math.min(await more.count().catch(() => 0), 3);
  for (let i = 0; i < n; i++) {
    const el = more.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    if (await el.evaluate((e) => Boolean(e.closest("a[href]"))).catch(() => true)) continue; // never follow a link
    await el.click({ timeout: 2000 }).catch(() => {});
    await sleep(jitter(400, 900));
  }
}

export function transcriberHeaders(env) {
  return { authorization: `Bearer ${env.TRANSCRIBER_TOKEN || ""}`, "content-type": "application/json" };
}

// Video posts: the transcriber service downloads the audio (with this browser's cookies for the site) and
// transcribes it locally. The cookies travel in this one request and are deleted there.
async function transcribe(context, url) {
  const cookies = cookieDomains(url).length ? netscapeCookies(await context.cookies().catch(() => []), url) : "";
  const res = await fetch(`${TRANSCRIBER_URL}/transcribe`, {
    method: "POST",
    headers: transcriberHeaders(process.env),
    body: JSON.stringify({ url, cookies }),
    signal: AbortSignal.timeout(15 * 60000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return String(body.text || "").trim();
}

async function readPage(context, url, { audio = false } = {}) {
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    await sleep(jitter(1500, 4000)); // time to "look at" the page
    await expandCaption(page);
    const data = await page.evaluate((checkCarousel) => {
      const pick = document.querySelector("article") || document.querySelector("main") || document.querySelector("[role=main]") || document.body;
      const text = (pick?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
      const hrefs = [...(pick || document).querySelectorAll("a[href]")].map((a) => a.href).slice(0, 200);
      const post = checkCarousel && (document.querySelector("article, .feed-shared-update-v2, .update-components-document")
        || pick.querySelector('[aria-roledescription="carousel"]'));
      const markers = post ? [...post.querySelectorAll("img, iframe, button, [role=button], [aria-label], [class*='page-number']")]
        .filter((el) => el.getClientRects().length && getComputedStyle(el).visibility === "visible" && !el.closest('[aria-hidden="true"]'))
        .map((el) => {
          if (el.matches("img, iframe")) {
            const { width, height } = el.getBoundingClientRect();
            return width >= 120 && height >= 100 ? `<${el.localName}>` : ""; // skip avatars and icons
          }
          const button = el.matches("button, [role=button]");
          const marker = document.createElement(button ? "button" : "span");
          const label = el.getAttribute("aria-label") || (button ? el.innerText : "") || "";
          const number = el.matches("[class*='page-number']") && (el.innerText || "").trim();
          if (/^\d+\s*(?:\/|of|de)\s*\d+$/i.test(number)) {
            marker.setAttribute("aria-label", `Page ${number}`);
          } else {
            marker.setAttribute("aria-label", label.trim());
          }
          return marker.outerHTML;
        }).join("") : "";
      return { title: document.title, text: text.slice(0, 15000), hrefs, hasVideo: Boolean(document.querySelector("video")), markers };
    }, audio);
    const finalUrl = page.url();
    let noteLen = 0;
    if (audio && data.hasVideo && TRANSCRIBER_URL && !looksBlocked(finalUrl, data.text)) {
      let transcript = "", failure = "";
      try {
        transcript = await transcribe(context, finalUrl);
        if (!transcript) failure = "no speech found";
      } catch (err) {
        failure = String(err.message || err).slice(0, 200);
      }
      if (failure) log(`audio not transcribed (${failure}): ${finalUrl}`);
      const extra = withTranscript("", transcript, failure);
      if (!transcript) noteLen = extra.length;
      // The transcript goes right after the post text, before any cited article, and is never the part that gets cut.
      data.text = (data.text.slice(0, Math.max(2000, 15000 - extra.length)) + extra).slice(0, 15000);
    }
    return { ...data, finalUrl, noteLen };
  } finally {
    await page.close().catch(() => {});
  }
}

async function round() {
  const state = await loadState();
  // Keep the original filters as a fallback for servers without readerQueue.
  const { links } = await api("/api/links?needsContent=1&status=unread&limit=30&readerQueue=1");
  const todo = links.filter((l) => /^https?:/.test(l.url) && shouldTry(state, l.id, Date.now(), l.rereadRequestedAt) && canVisit(state, l.url, PER_SITE_PER_DAY));
  if (!todo.length) return log(`nothing to read (${links.length} without text, waiting for caps or retry windows)`);

  log(`reading ${todo.length} link(s)`);
  const browser = await openBrowser({ headless: true });
  try {
    for (const link of todo) {
      noteAttempt(state, link.id, Date.now(), link.rereadRequestedAt);
      countVisit(state, link.url);
      await saveState(state);
      try {
        const page = await readPage(browser.context, link.url, { audio: true });
        const blocked = looksBlocked(page.finalUrl, page.text);
        if (blocked) {
          log(`blocked (${blocked}): ${link.url}`);
          await api(`/api/links/${link.id}/reader`, { method: "POST", body: JSON.stringify({ status: blocked }) }).catch(() => {});
          continue;
        }
        let content = page.text;
        const outbound = pickOutbound(link.url, page.hrefs);
        if (outbound && canVisit(state, outbound, PER_SITE_PER_DAY)) {
          countVisit(state, outbound);
          const art = await readPage(browser.context, outbound).catch(() => null);
          if (art && !looksBlocked(art.finalUrl, art.text) && art.text.length > 400) {
            content = `${content}\n\nCited article (${outbound}):\n${art.text}`.slice(0, 15000);
          }
        }
        // The "audio not transcribed" note is not content.
        const meaningful = content.length - (page.noteLen || 0);
        const carousel = hasUnreadCarousel(page.finalUrl, page.markers);
        const { path, body } = captureRequest({ ...link, title: page.title }, content, meaningful, carousel);
        const result = await api(path, { method: "POST", body: JSON.stringify(body) });
        if (body.status) {
          log(carousel ? `partial capture: ${link.url}` : `too little text (${meaningful}): ${link.url}`);
          continue;
        }
        log(result.completed ? `completed: ${link.url}` : `sent (no change): ${link.url}`);
        const legacy = missingPartial(link.id, body, result);
        if (legacy) await api(legacy.path, { method: "POST", body: JSON.stringify(legacy.body) });
        if (carousel) log(`partial capture (caption saved): ${link.url}`);
      } catch (err) {
        log(`error on ${link.url}: ${err.message}`);
      }
      await saveState(state);
      await sleep(jitter(PAUSE_MIN * 1000, PAUSE_MAX * 1000)); // pause between links, like a person reading
    }
  } finally {
    await browser.close();
  }
}

async function loginMode() {
  if (CDP_URL) return log("READER_CDP_URL is set: log in directly in that Chrome.");
  log("Opening the browser for login. Open noVNC (port 6080), sign in to each site, and close the window when done.");
  const browser = await openBrowser({ headless: false });
  for (const u of LOGIN_PAGES) {
    const p = await browser.context.newPage();
    await p.goto(u.trim()).catch(() => {});
  }
  await new Promise((resolve) => browser.context.on("close", resolve));
  log("Browser closed. Sessions saved in the profile.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2] || "loop";
  if (!TOKEN && mode !== "login") {
    console.error("Set READER_TOKEN (the reader key listed in CLIENT_TOKENS on the server).");
    process.exit(1);
  }
  if (mode === "login") await loginMode();
  else if (mode === "once") await round();
  else {
    log(`reader running: ${SERVER}, every ${INTERVAL_MIN} min, ${PER_SITE_PER_DAY > 0 ? `up to ${PER_SITE_PER_DAY} pages per site per day` : "no daily cap"}${CDP_URL ? ", using an existing Chrome" : ""}`);
    for (;;) {
      await round().catch((err) => log("round failed:", err.message));
      await sleep(INTERVAL_MIN * 60000);
    }
  }
}
