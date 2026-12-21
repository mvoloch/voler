// Formats replies for WhatsApp: bold with *, bare links (WhatsApp makes them clickable),
// and a cut at 4,096 UTF-16 units (JavaScript's .length measures exactly that).
// Every function takes an optional language; the default is the server's APP_LANG.
import { LANG, strings } from "./i18n.js";

export const WHATSAPP_LIMIT = 4096;

export function fitWhatsApp(text, { limit = WHATSAPP_LIMIT, moreUrl = "", lang = LANG } = {}) {
  if (text.length <= limit) return text;
  const tail = `\n\n${strings(lang).continues(moreUrl)}`;
  const cut = text.slice(0, limit - tail.length);
  const lastBreak = cut.lastIndexOf("\n");
  return (lastBreak > limit * 0.5 ? cut.slice(0, lastBreak) : cut).trimEnd() + tail;
}

export function markdownToWhatsApp(md) {
  return md
    .split("\n")
    .map((line) => {
      let l = line
        .replace(/\*\*(.+?)\*\*/g, "*$1*")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 $2");
      const h = l.match(/^#{1,6}\s+(.*)/);
      if (h) return `*${h[1].replace(/\*/g, "")}*`;
      l = l.replace(/^\s*[-*]\s+/, "• ");
      return l;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const where = (l) => (l.subtopic ? `${l.category} > ${l.subtopic}` : l.category);
const short = (s, n = 90) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const mins = (l) => (l.readingMinutes ? ` (${l.readingMinutes} min)` : "");

export function savedMessage(items, { lang = LANG } = {}) {
  const s = strings(lang);
  if (!items.length) return s.noLink;
  const lines = items.map(({ link, duplicate }) => {
    const title = short(link.title && link.title !== link.url ? link.title : link.url);
    if (duplicate) return `• ${s.alreadySaved}: ${title}`;
    const pending = link.classifiedBy === "pending";
    const a = link.analysis;
    const top = a?.projects?.[0];
    const verdict = a
      ? `\n  ${s.verdict[a.verdict] || a.verdict} (${s.priority[a.priority] || a.priority})${top && top.score >= 50 ? `: ${top.name}` : ""}${a.action ? `\n  ${s.action}: ${short(a.action, 160)}` : ""}`
      : "";
    const missing = link.needsContent ? `\n  ${s.missingText}` : "";
    return `• ${title}${mins(link)}\n  ${pending ? s.classifying : s.inTopic(where(link))}${verdict}${missing}`;
  });
  return fitWhatsApp(`${items.length === 1 ? s.saved : s.savedMany(items.length)}:\n${lines.join("\n")}`, { lang });
}

export function suggestMessage(links, minutes, { lang = LANG } = {}) {
  const s = strings(lang);
  if (!links.length) return minutes ? s.suggestNothingFits(minutes) : s.suggestEmpty;
  const body = links
    .map((l, i) => {
      const why = l.reason && l.reason !== `${l.readingMinutes} min` ? `\n_${l.reason.replace(/, \d+ min$/, "")}_` : "";
      return `${i + 1}. *${short(l.title)}*${mins(l)}\n${l.url}${why}`;
    })
    .join("\n\n");
  return fitWhatsApp(`${s.suggestHead(minutes)}\n\n${body}`, { lang });
}

export function digestMessage(digest, appUrl, { lang = LANG } = {}) {
  const s = strings(lang);
  if (!digest) return s.noDigest;
  const date = new Date(digest.at).toLocaleDateString(s.dateLocale, { timeZone: "UTC" });
  return fitWhatsApp(`*${s.digestTitle(date)}*\n\n${markdownToWhatsApp(digest.markdown)}`, { moreUrl: appUrl ? `${appUrl}/agent.html` : "", lang });
}
