// Settings shared by the server and the brain triage. Each one has a default that suits a new installation.
const list = (v) => String(v || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
// "chrome" is how the browser extension appears.
const RESERVED = ["owner", "reader", "email", "chrome"];

// Name, in CLIENT_TOKENS, of the client that reads saved items and files the good ones in your notes.
export const BRAIN_CLIENT = list(process.env.BRAIN_CLIENT)[0] || "brain";
if (RESERVED.includes(BRAIN_CLIENT)) throw new Error(`BRAIN_CLIENT can't be ${BRAIN_CLIENT}: that name is reserved.`);
// Other clients that may read (never write) today's recommendations.
export const BRAIN_READERS = list(process.env.BRAIN_READERS);
// The brain client ends its model name with this when it opened the primary source. Automatic decisions require it.
export const SOURCE_SUFFIX = (process.env.BRAIN_SOURCE_SUFFIX || "").trim() || "+source";

function validZone(zone) {
  try { return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone; } catch { return ""; }
}
const wanted = (process.env.TIMEZONE || "").trim();
export const TIMEZONE = (wanted && validZone(wanted)) || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
if (wanted && !validZone(wanted)) console.error(`TIMEZONE "${wanted}" is not valid. Using ${TIMEZONE}.`);

// Recommendations: allowed hours (from-to, 24 h, end not included) and how many per day.
export function parseHours(v) {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(String(v || "").trim());
  const [from, to] = m ? [Number(m[1]), Number(m[2])] : [9, 20];
  return from < to && to <= 24 ? { from, to } : { from: 9, to: 20 };
}
export const NUDGE_HOURS = parseHours(process.env.NUDGE_HOURS);
export const NUDGE_DAILY_LIMIT = /^\d+$/.test(process.env.NUDGE_DAILY_LIMIT || "") ? Number(process.env.NUDGE_DAILY_LIMIT) : 3;

// Automatic decisions carry the client's name; the owner's carry "owner".
export const isAutomatic = (brain) => !!brain?.decidedBy && brain.decidedBy !== "owner";
