// Pure reader functions (testable without a browser).

const LOGIN_HINTS = [/\/login/i, /\/authwall/i, /\/checkpoint/i, /\/signin/i, /\/i\/flow\/login/i, /accounts\/login/i, /\/uas\/login/i];

// Did the site send us to a login or verification screen?
export function looksBlocked(finalUrl, text) {
  if (LOGIN_HINTS.some((re) => re.test(finalUrl))) return "login";
  const t = (text || "").slice(0, 3000).toLowerCase();
  if (/captcha|verify you are human|confirme que você é humano|unusual activity|atividade incomum/.test(t)) return "verification";
  if (t.length < 400 && /(sign in|entrar|log in|faça login|inicie sessão)/.test(t)) return "login";
  return "";
}

// The reader copies visible text. It does not read the images or embedded pages of a carousel.
// These tags come from visible media and controls in the post, not from its caption.
export function hasUnreadCarousel(pageUrl, markers) {
  const site = cookieDomains(pageUrl)[0];
  if (site !== "instagram.com" && site !== "linkedin.com") return false;
  if (!/<(?:img|iframe)\b/i.test(markers)) return false;
  const next = /^(?:next|próximo|próxima|avançar)(?: (?:slide|page|image|card|página|imagem|cartão))?$/i;
  const count = /^(?:slide|page|image|card|página|imagem|cartão)\s+(\d+)\s*(?:of|de|\/)\s*(\d+)$/i;
  for (const [, tag, attrs] of markers.matchAll(/<([a-z][\w-]*)(\s[^>]*)?>/gi)) {
    const label = attrs?.match(/\saria-label=["']([^"']+)["']/i)?.[1]?.trim() || "";
    const button = tag.toLowerCase() === "button" || /\srole=["']button["']/i.test(attrs);
    if (button && next.test(label)) return true;
    const match = count.exec(label);
    if (match && Number(match[1]) >= 1 && Number(match[1]) <= Number(match[2]) && Number(match[2]) > 1) return true;
  }
  return false;
}

export function captureRequest({ id, url, title }, content, meaningful, carousel) {
  if (meaningful < 400) {
    const body = carousel ? { status: "partial", content: meaningful > 0 ? content : "" } : { status: "no-text" };
    return { path: `/api/links/${id}/reader`, body };
  }
  const body = { url, title, content, source: "reader" };
  if (carousel) body.captureStatus = "partial";
  return { path: "/api/links", body };
}

// A server older than captureStatus saves the caption without the mark: send the mark the old way.
export function missingPartial(id, body, result) {
  if (body.captureStatus !== "partial" || result?.link?.readerStatus?.status === "partial") return null;
  return { path: `/api/links/${id}/reader`, body: { status: "partial" } };
}

// First relevant external link in a post (many posts are just a teaser for an article).
export function pickOutbound(pageUrl, hrefs) {
  let host;
  try {
    host = new URL(pageUrl).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
  const skip = /(linkedin|licdn|x\.com|twitter|t\.co$|instagram|facebook|fb\.com|reddit|redd\.it|google|apple\.com|youtube\.com\/(channel|user)|bit\.ly\/?$)/i;
  for (const raw of hrefs) {
    try {
      const u = new URL(raw);
      const h = u.hostname.replace(/^www\./, "");
      if (!/^https?:$/.test(u.protocol) || h === host || skip.test(h)) continue;
      return u.toString();
    } catch {}
  }
  return "";
}

// Daily cap per site, so the volume looks like one person reading.
// perDay of 0 (or anything not positive) means no cap.
export function canVisit(state, url, perDay, now = Date.now()) {
  if (!(perDay > 0)) return true;
  const host = new URL(url).hostname.replace(/^www\./, "");
  const day = new Date(now).toISOString().slice(0, 10);
  const key = `${day}:${host}`;
  return (state.visits?.[key] || 0) < perDay;
}

export function countVisit(state, url, now = Date.now()) {
  const host = new URL(url).hostname.replace(/^www\./, "");
  const key = `${new Date(now).toISOString().slice(0, 10)}:${host}`;
  state.visits = Object.fromEntries(Object.entries(state.visits || {}).filter(([k]) => k.slice(0, 10) >= new Date(now - 3 * 86400000).toISOString().slice(0, 10)));
  state.visits[key] = (state.visits[key] || 0) + 1;
}

// An owner request starts a new series. Keep the same on-disk count and last fields.
function previousAttempt(state, id, rereadRequestedAt) {
  const a = state.attempts?.[id];
  return a && Date.parse(rereadRequestedAt) > a.last ? null : a;
}

// Do not insist: up to 3 tries per link, at least 6 hours apart.
export function shouldTry(state, id, now = Date.now(), rereadRequestedAt) {
  const a = previousAttempt(state, id, rereadRequestedAt);
  if (!a) return true;
  return a.count < 3 && now - a.last > 6 * 3600000;
}

export function noteAttempt(state, id, now = Date.now(), rereadRequestedAt) {
  state.attempts ??= {};
  const a = previousAttempt(state, id, rereadRequestedAt);
  state.attempts[id] = { count: (a?.count || 0) + 1, last: Math.max(now, Date.parse(rereadRequestedAt) || 0) };
}

// Sites whose video posts the transcriber can open with the reader's own session cookies.
const COOKIE_SITES = [["instagram.com"], ["linkedin.com"], ["x.com", "twitter.com"]];

// Domains whose cookies may be sent along for this page ([] when the site is not one of them).
export function cookieDomains(pageUrl) {
  let host;
  try {
    host = new URL(pageUrl).hostname.toLowerCase();
  } catch {
    return [];
  }
  return COOKIE_SITES.find((g) => g.some((d) => host === d || host.endsWith(`.${d}`))) || [];
}

// Netscape cookies.txt (what yt-dlp reads), only with the cookies of the page's own site.
export function netscapeCookies(cookies, pageUrl) {
  const domains = cookieDomains(pageUrl);
  const clean = (v) => String(v ?? "").replace(/[\t\r\n]/g, "");
  const lines = ["# Netscape HTTP Cookie File"];
  for (const c of cookies || []) {
    const d = String(c.domain || "").replace(/^\./, "").toLowerCase();
    if (!d || !domains.some((x) => d === x || d.endsWith(`.${x}`))) continue;
    const expires = c.expires > 0 ? Math.floor(c.expires) : 0;
    lines.push([
      `${c.httpOnly ? "#HttpOnly_" : ""}${clean(c.domain)}`,
      String(c.domain).startsWith(".") ? "TRUE" : "FALSE",
      clean(c.path || "/"),
      c.secure ? "TRUE" : "FALSE",
      String(expires),
      clean(c.name),
      clean(c.value),
    ].join("\t"));
  }
  return lines.length > 1 ? `${lines.join("\n")}\n` : "";
}

// Text the post is judged on: the page plus the audio transcript, when there is one.
export function withTranscript(text, transcript, failure = "") {
  if (transcript) return `${text}\n\nAudio transcript:\n${transcript}`;
  if (failure) return `${text}\n\n[audio not transcribed: ${failure}]`;
  return text;
}
