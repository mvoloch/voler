const $ = (id) => document.getElementById(id);
const msg = (key, ...subs) => chrome.i18n.getMessage(key, subs.map(String)) || key;

// Interface text comes from _locales/<browser language>/messages.json.
document.documentElement.lang = chrome.i18n.getUILanguage();
for (const el of document.querySelectorAll("[data-msg]")) el.textContent = msg(el.dataset.msg);
for (const el of document.querySelectorAll("[data-msg-placeholder]")) el.placeholder = msg(el.dataset.msgPlaceholder);

function show(el, text, kind = "") {
  el.textContent = text;
  el.className = `status ${kind}`;
}

// Saved credential: "vd_..." came from the password; anything else is the long key from older
// versions, which keeps working until you sign in with the password.
chrome.storage.local.get(["server", "token"]).then(({ server, token }) => {
  $("server").value = server || "";
  if (token && !token.startsWith("vd_")) {
    show($("status"), msg("usingLongKey"));
  } else if (token) {
    show($("status"), msg("connected"), "ok");
  }
});

// A clear message for every server answer.
async function exchange(server, password) {
  let res;
  try {
    res = await fetch(`${server}/api/device-token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password, name: browserName() }),
    });
  } catch {
    throw new Error(msg("errUnreachable"));
  }
  const body = await res.json().catch(() => ({}));
  if (res.ok && body.token) return body.token;
  if (res.status === 401) throw new Error(msg("errWrongPassword"));
  if (res.status === 429) throw new Error(msg("errLocked"));
  if (res.status === 409) throw new Error(msg("errNoPassword"));
  if (res.status === 404) throw new Error(msg("errOldServer"));
  throw new Error(body.error ? msg("errRefused", body.error) : msg("errStatus", res.status));
}

function browserName() {
  const ua = navigator.userAgent;
  const b = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Chrome\//.test(ua) ? "Chrome" : msg("browserGeneric");
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "";
  return msg("deviceName", b, os ? msg("deviceOn", os) : "");
}

$("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const server = $("server").value.trim().replace(/\/+$/, "");
  const password = $("password").value;
  const status = $("status");
  const button = $("save");
  button.disabled = true;
  show(status, msg("testing"));
  try {
    let origin;
    try {
      origin = new URL(server).origin;
    } catch {
      throw new Error(msg("errBadAddress"));
    }
    // Asks permission for your server only, not for every site.
    const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
    if (!granted) throw new Error(msg("errPermission"));

    let { token } = await chrome.storage.local.get("token");
    if (password) token = await exchange(server, password);
    if (!token) throw new Error(msg("errTypePassword"));

    const res = await fetch(`${server}/api/categories`, { headers: { authorization: `Bearer ${token}` } }).catch(() => null);
    if (!res) throw new Error(msg("errUnreachable"));
    if (res.status === 401) throw new Error(msg("errRevoked"));
    if (!res.ok) throw new Error(msg("errStatus", res.status));

    await chrome.storage.local.set({ server, token });
    $("password").value = "";
    show(status, msg("ready"), "ok");
    $("close").hidden = false;
    chrome.runtime.sendMessage("refresh-pending").catch(() => {});
  } catch (err) {
    show(status, err.message, "err");
  } finally {
    button.disabled = false;
  }
});

const SITES = ["https://*.linkedin.com/*", "https://*.x.com/*", "https://x.com/*", "https://*.twitter.com/*", "https://*.instagram.com/*", "https://*.facebook.com/*", "https://*.threads.net/*"];
chrome.storage.local.get("autoComplete").then(({ autoComplete }) => {
  if (autoComplete) show($("auto-status"), msg("autoOn"), "ok");
});
$("auto").addEventListener("click", async () => {
  const granted = await chrome.permissions.request({ origins: SITES });
  await chrome.storage.local.set({ autoComplete: granted });
  if (granted) {
    show($("auto-status"), msg("autoOnDetail"), "ok");
    $("close").hidden = false;
    chrome.runtime.sendMessage("refresh-pending").catch(() => {});
  } else {
    show($("auto-status"), msg("permissionDenied"), "err");
  }
});

// Closes the options tab. window.close() alone can be ignored in a tab the browser opened.
$("close").addEventListener("click", async () => {
  try {
    const tab = await chrome.tabs.getCurrent();
    if (tab?.id) return chrome.tabs.remove(tab.id);
  } catch {}
  window.close();
});
