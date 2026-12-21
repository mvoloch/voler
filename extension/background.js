// Right-click menu and toolbar button: send the link and the page text to Voler.
// Because reading happens in your browser, it works on sites behind login (LinkedIn, X, Instagram)
// without storing a password or session anywhere.
const msg = (key, ...subs) => chrome.i18n.getMessage(key, subs.map(String)) || key;

const SOCIAL = ["linkedin.com", "x.com", "twitter.com", "instagram.com", "facebook.com", "threads.net"];

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: "page", title: msg("menuPage"), contexts: ["page"] });
  chrome.contextMenus.create({ id: "link", title: msg("menuLink"), contexts: ["link"] });
  chrome.contextMenus.create({ id: "selection", title: msg("menuSelection"), contexts: ["selection"] });
  chrome.alarms.create("refresh-pending", { periodInMinutes: 15 });
  chrome.storage.local.get(["server", "token"]).then(({ server, token }) => {
    if (!server || !token) chrome.runtime.openOptionsPage();
  });
});
chrome.runtime.onStartup.addListener(refreshPending);
chrome.alarms.onAlarm.addListener((a) => a.name === "refresh-pending" && refreshPending());

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "link") return send({ url: info.linkUrl, title: info.selectionText || "" });
  const page = await capture(tab.id);
  if (info.menuItemId === "selection") return send({ url: tab.url, title: tab.title, note: info.selectionText, content: page?.text });
  return send({ url: tab.url, title: page?.title || tab.title, content: page?.text });
});

chrome.action.onClicked.addListener(async (tab) => {
  const page = await capture(tab.id);
  send({ url: tab.url, title: page?.title || tab.title, content: page?.text });
});

// Reads the tab's main text. Runs inside the page, with the login you already have.
async function capture(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const pick = document.querySelector("article") || document.querySelector("main") || document.body;
        const text = (pick?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
        return { title: document.title, text: text.slice(0, 15000) };
      },
    });
    return res?.result || null;
  } catch {
    return null; // internal browser pages or no permission
  }
}

async function config() {
  const { server, token } = await chrome.storage.local.get(["server", "token"]);
  return server && token ? { server: server.replace(/\/$/, ""), token } : null;
}

async function send(payload, { quiet = false } = {}) {
  const cfg = await config();
  if (!cfg) return chrome.runtime.openOptionsPage();
  try {
    const res = await fetch(`${cfg.server}/api/links`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify({ ...payload, source: "chrome" }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) {
      if (!quiet) chrome.runtime.openOptionsPage();
      throw new Error(msg("errReconnect"));
    }
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    const text = body.completed ? msg("notifyCompleted") : body.duplicate ? msg("notifyDuplicate") : msg("notifySaved");
    if (!quiet) notify(text, payload.title || payload.url);
    badge(body.completed ? "+" : "OK", "#2f6b45");
    return body;
  } catch (err) {
    if (!quiet) notify(msg("notifyFailed"), err.message);
    badge("!", "#a33a2c");
  }
}

// Links saved from the phone without text (e.g. LinkedIn) sit on a waiting list.
// When you open one of them here, the extension completes the text by itself.
const key = (u) => {
  try {
    const x = new URL(u);
    return (x.hostname.replace(/^www\./, "") + x.pathname.replace(/\/$/, "")).toLowerCase();
  } catch {
    return "";
  }
};

async function refreshPending() {
  const cfg = await config();
  if (!cfg) return;
  try {
    const res = await fetch(`${cfg.server}/api/links?needsContent=1&limit=300`, { headers: { authorization: `Bearer ${cfg.token}` } });
    if (!res.ok) return;
    const { links } = await res.json();
    await chrome.storage.local.set({ pending: links.map((l) => key(l.url)).filter(Boolean) });
  } catch {}
}

chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  if (change.status !== "complete" || !tab.url?.startsWith("http")) return;
  const host = new URL(tab.url).hostname.replace(/^www\./, "");
  if (!SOCIAL.some((s) => host === s || host.endsWith(`.${s}`))) return;
  const { pending = [], autoComplete } = await chrome.storage.local.get(["pending", "autoComplete"]);
  const k = key(tab.url);
  if (!autoComplete || !pending.includes(k)) return;
  await new Promise((r) => setTimeout(r, 2500)); // waits for the content to load
  const page = await capture(tabId);
  if (!page || page.text.length < 400) return;
  const body = await send({ url: tab.url, title: page.title, content: page.text }, { quiet: true });
  if (body?.completed) {
    await chrome.storage.local.set({ pending: pending.filter((x) => x !== k) });
    notify(msg("notifyAutoCompleted"), page.title);
  }
});

function notify(title, message) {
  chrome.notifications.create({ type: "basic", iconUrl: "icon-128.png", title, message: String(message).slice(0, 200) });
}

function badge(text, color) {
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text });
  setTimeout(() => chrome.action.setBadgeText({ text: "" }), 2500);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg === "refresh-pending") refreshPending();
});
