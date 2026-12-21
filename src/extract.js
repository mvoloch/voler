// Fetches the page for its title, description and a text excerpt.
// The excerpt feeds classification. Failures here never block saving.
import dns from "node:dns/promises";
import net from "node:net";

const MAX_BYTES = 1_500_000;
const TIMEOUT_MS = 8000;

// X posts have a public oEmbed endpoint that returns the text without login.
async function fetchXPost(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)(x|twitter)\.com$/.test(u.hostname) || !/\/status\//.test(u.pathname)) return null;
    const res = await fetch(`https://publish.twitter.com/oembed?omit_script=1&url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = await res.json();
    const text = decode(String(data.html || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    return { title: `${data.author_name || "Post on X"}: ${text.slice(0, 80)}`, description: "", text, publishedAt: "", siteName: "X", wordCount: text.split(" ").length, lang: "" };
  } catch {
    return null;
  }
}

// maxText: how much of the page text to keep (sorting needs 4000 characters; the deep dive wants more).
export async function fetchPageInfo(url, { maxText = 4000 } = {}) {
  const xPost = await fetchXPost(url);
  if (xPost) return xPost;
  const info = { title: "", description: "", text: "", publishedAt: "", siteName: "", wordCount: 0, lang: "" };
  try {
    // Follow redirects by hand so every hop is checked.
    let u = new URL(url);
    let res;
    for (let hop = 0; hop < 5; hop++) {
      if (!["http:", "https:"].includes(u.protocol)) return info;
      if (await isPrivateHost(u.hostname)) return info;
      res = await fetch(u, {
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; VolerBot/0.1)",
          accept: "text/html,application/xhtml+xml",
        },
      });
      const next = res.status >= 300 && res.status < 400 && res.headers.get("location");
      if (!next) break;
      u = new URL(next, u);
    }
    const type = res.headers.get("content-type") || "";
    if (!res.ok || !type.includes("html")) return info;

    const html = await readLimited(res, MAX_BYTES);
    return parseHtml(html, { maxText });
  } catch {
    return info;
  }
}

export function parseHtml(html, { maxText = 4000 } = {}) {
  const meta = (attr, name) => {
    const re = new RegExp(
      `<meta[^>]+${attr}=["']${name}["'][^>]*content=["']([^"']*)["']|<meta[^>]+content=["']([^"']*)["'][^>]*${attr}=["']${name}["']`,
      "i",
    );
    const m = html.match(re);
    return m ? decode(m[1] ?? m[2] ?? "") : "";
  };
  const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = meta("property", "og:title") || (titleTag ? decode(titleTag[1]) : "");
  const description =
    meta("property", "og:description") || meta("name", "description") || meta("name", "twitter:description");
  const fullText = decode(
    html
      .replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
  const ld = html.match(/"datePublished"\s*:\s*"([^"]+)"/i);
  const timeTag = html.match(/<time[^>]+datetime=["']([^"']+)["']/i);
  const published =
    meta("property", "article:published_time") ||
    meta("name", "date") ||
    meta("itemprop", "datePublished") ||
    meta("name", "parsely-pub-date") ||
    (ld ? ld[1] : "") ||
    (timeTag ? timeTag[1] : "");
  const langMatch = html.match(/<html[^>]+lang=["']([a-zA-Z-]+)["']/i);
  return {
    title: clean(title),
    description: clean(description),
    text: fullText.slice(0, maxText),
    wordCount: fullText ? fullText.split(" ").length : 0,
    publishedAt: toIsoDate(published),
    siteName: clean(meta("property", "og:site_name")),
    lang: langMatch ? langMatch[1].slice(0, 2).toLowerCase() : "",
  };
}

function toIsoDate(s) {
  if (!s) return "";
  const d = new Date(s);
  if (Number.isNaN(d.getTime()) || d.getFullYear() < 1990 || d > new Date(Date.now() + 86400000)) return "";
  return d.toISOString();
}

async function readLimited(res, limit) {
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (total < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  reader.cancel().catch(() => {});
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}

// Keeps the server from being used to reach the machine's internal network.
async function isPrivateHost(hostname) {
  if (hostname === "localhost") return true;
  const addrs = net.isIP(hostname) ? [hostname] : (await dns.lookup(hostname, { all: true })).map((a) => a.address);
  return addrs.some(isPrivateIp);
}

export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const v = ip.toLowerCase();
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80") || v.startsWith("::ffff:127.") || v.startsWith("::ffff:10.") || v.startsWith("::ffff:192.168.");
}

function decode(s) {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function clean(s) {
  return s.replace(/\s+/g, " ").trim().slice(0, 300);
}
