// Tasks in Notion: one tap turns an action plan's task into a page in your Notion task database.
// Setup (More tab): an internal integration token from notion.so/profile/integrations, and the link to a
// database shared with that integration (database menu > Connections). The token stays in secrets.json.
// API version 2025-09-03: pages in a database have the database's *data source* as their parent.
import { t } from "./i18n.js";

const API = process.env.NOTION_API_URL || "https://api.notion.com/v1"; // overridable for tests
const VERSION = "2025-09-03";

async function call(token, method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "notion-version": VERSION, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = res.status === 401 ? "Notion rejected the token"
      : res.status === 404 ? "database not found: share it with your integration (database menu > Connections)"
      : data.message || `Notion answered ${res.status}`;
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return data;
}

// Accepts a Notion link or a bare ID and returns the 32-character ID.
export function databaseIdFrom(ref = "") {
  const hex = String(ref).replace(/-/g, "").match(/[0-9a-f]{32}/i);
  return hex ? hex[0].toLowerCase() : "";
}

// Checks the token and database, and works out which properties to fill.
export async function connectNotion(token, databaseRef) {
  const databaseId = databaseIdFrom(databaseRef);
  if (!databaseId) throw new Error("paste the link to a Notion database");
  const db = await call(token, "GET", `/databases/${databaseId}`);
  const dataSourceId = db.data_sources?.[0]?.id;
  if (!dataSourceId) throw new Error("this database has no data source");
  const ds = await call(token, "GET", `/data_sources/${dataSourceId}`);
  const props = Object.entries(ds.properties || {});
  const find = (types, names) => props.find(([n, p]) => types.includes(p.type) && names.test(n))?.[0] || "";
  return {
    databaseId,
    dataSourceId,
    title: (db.title || []).map((t) => t.plain_text).join("") || "Notion",
    url: db.url || "",
    map: {
      title: props.find(([, p]) => p.type === "title")?.[0] || "Name",
      source: find(["url"], /source|fonte|link|url/i),
      project: find(["select", "multi_select", "rich_text"], /project|projeto/i),
      projectType: props.find(([n]) => n === find(["select", "multi_select", "rich_text"], /project|projeto/i))?.[1].type || "",
    },
  };
}

// Markdown-ish body into Notion blocks: "- x" bullets, "1. x" numbered, the rest paragraphs.
// Inline Markdown into Notion rich text: `code` and **bold** keep their formatting.
export function richText(s = "") {
  const out = [];
  for (const part of String(s).slice(0, 1900).split(/(`[^`]+`|\*\*[^*]+\*\*)/)) {
    if (!part) continue;
    if (/^`[^`]+`$/.test(part)) out.push({ type: "text", text: { content: part.slice(1, -1) }, annotations: { code: true } });
    else if (/^\*\*[^*]+\*\*$/.test(part)) out.push({ type: "text", text: { content: part.slice(2, -2) }, annotations: { bold: true } });
    else {
      // Bare URLs become links, so "In Voler" and "Source" open with one tap.
      for (const bit of part.split(/(https?:\/\/[^\s)]+)/)) {
        if (!bit) continue;
        out.push(/^https?:\/\//.test(bit) ? { type: "text", text: { content: bit, link: { url: bit } } } : { type: "text", text: { content: bit } });
      }
    }
  }
  return out.slice(0, 100);
}

export function toBlocks(markdown = "") {
  const text = richText;
  return String(markdown).split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 90).map((line) => {
    if (/^[-*]\s+/.test(line)) return { object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: text(line.replace(/^[-*]\s+/, "")) } };
    if (/^\d+[.)]\s+/.test(line)) return { object: "block", type: "numbered_list_item", numbered_list_item: { rich_text: text(line.replace(/^\d+[.)]\s+/, "")) } };
    if (/^#{1,3}\s+/.test(line)) return { object: "block", type: "heading_3", heading_3: { rich_text: text(line.replace(/^#+\s+/, "")) } };
    return { object: "block", type: "paragraph", paragraph: { rich_text: text(line) } };
  });
}

export function taskPage(conn, { title, body, sourceUrl, project, volerUrl }) {
  const m = conn.map;
  const properties = { [m.title]: { title: [{ type: "text", text: { content: String(title).slice(0, 200) } }] } };
  if (m.source && sourceUrl) properties[m.source] = { url: sourceUrl };
  if (m.project && project) {
    if (m.projectType === "select") properties[m.project] = { select: { name: project.slice(0, 100) } };
    else if (m.projectType === "multi_select") properties[m.project] = { multi_select: [{ name: project.slice(0, 100) }] };
    else properties[m.project] = { rich_text: [{ type: "text", text: { content: project } }] };
  }
  const footer = [sourceUrl && `${t.taskLabels.source}: ${sourceUrl}`, volerUrl && `${t.taskLabels.voler}: ${volerUrl}`].filter(Boolean).join("\n");
  return {
    parent: { type: "data_source_id", data_source_id: conn.dataSourceId },
    properties,
    children: toBlocks([body, "", footer].join("\n")),
  };
}

export async function createNotionTask(token, conn, task) {
  const page = await call(token, "POST", "/pages", taskPage(conn, task));
  return { id: page.id, url: page.url };
}
