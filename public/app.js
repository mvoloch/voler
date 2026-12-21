// Voler's main screen: Now (what to read), Library (everything), Projects and More.
import { t, fmtDate } from "/i18n.js";

const $ = (id) => document.getElementById(id);
const DAY = 86400000;
const VERDICT = t("verdict");
const TIMES = ["", "5", "15", "30"].map((v) => [v, t("times")[v]]);

const state = {
  tab: "now",
  minutes: "",
  groupBy: "topic",
  q: "",
  filters: { status: "unread" },
  project: "",
  facets: {},
  categories: [],
  brain: false, // is a brain client configured on the server?
  cache: new Map(), // id -> link, to open the detail view
};

// ---------- helpers ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "content-type": "application/json", ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) {
    location.href = `/login.html?next=${encodeURIComponent(location.pathname + location.hash)}`;
    throw new Error(t("loginNeeded"));
  }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.json();
}

function toast(msg) {
  const box = $("toast");
  box.textContent = msg;
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (box.hidden = true), 3200);
}

function h(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) n.append(c);
  return n;
}

// Files show their type (PDF, DOCX...) where links show their site.
const fileLabel = (l) => (l.file ? l.file.name.split(".").pop().toUpperCase() : "");
const MB = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const domain = (u) => {
  try { return new URL(u).hostname.replace(/^www\./, "") || t("screenshot"); } catch { return t("screenshot"); }
};
const topProject = (l) => {
  const p = l.analysis?.projects?.[0];
  return p && p.score >= 50 ? p.name : "";
};
// Until the real title arrives, show "Link from site" instead of the raw address.
const titleOf = (l) => (l.title && l.title !== l.url ? l.title : t("linkFrom", domain(l.url)));
const remember = (links) => links.forEach((l) => state.cache.set(l.id, l));

// ---------- card ----------
function card(l) {
  const meta = [l.file ? fileLabel(l) : domain(l.url), l.readingMinutes ? `${l.readingMinutes} min` : "", l.subtopic || l.category]
    .filter(Boolean).join(" · ");
  const capture = readerHelp(l, { brief: true });
  let why;
  if (l.classifiedBy === "pending") {
    why = h("span", { class: "item-why" }, h("span", { class: "dot" }), t("analyzing"));
  } else if (l.analysis) {
    const top = topProject(l);
    why = h("span", { class: "item-why" },
      h("span", { class: `pill ${l.analysis.verdict}` }, VERDICT[l.analysis.verdict]),
      top ? `${top}. ` : "",
      l.analysis.reason);
  } else if (l.needsContent && !capture) {
    why = h("span", { class: "item-why" }, h("span", { class: "pill neutral" }, t("noText")), t("noTextHint"));
  } else {
    why = l.summary ? h("span", { class: "item-why" }, l.summary) : null;
  }
  const done = l.status !== "unread";
  return h("li", { class: "item" },
    h("button", { class: "item-main", type: "button", onclick: () => openDetail(l.id) },
      h("span", { class: "item-title" }, titleOf(l)),
      h("span", { class: "item-meta" }, meta),
      why,
      capture ? h("span", { class: "item-why" }, capture) : null),
    h("button", {
      class: "check", type: "button",
      "aria-label": done ? t("backToQueue") : t("markRead"),
      title: done ? t("backToQueue") : t("markRead"),
      onclick: () => setStatus(l.id, done ? "unread" : "read"),
    }, h("span", {}, done ? "↺" : "✓")));
}

async function setStatus(id, status) {
  await api(`/api/links/${id}`, { method: "PATCH", body: { status } });
  toast(status === "read" ? t("toastRead") : status === "archived" ? t("toastArchived") : t("toastUnread"));
  refresh();
}

// ---------- Now ----------
async function loadNow() {
  const p = new URLSearchParams({ limit: "20" });
  if (state.minutes) p.set("minutes", state.minutes);
  const [{ links }, recent, needs, act] = await Promise.all([
    api(`/api/suggest?${p}`),
    api("/api/links?status=unread&limit=8"),
    api("/api/links?status=unread&needsContent=1&limit=1"),
    api("/api/links?stage=analyzed,acting&limit=5"),
  ]);
  remember(act.links);
  $("act").replaceChildren(...act.links.map(card));
  $("act-label").hidden = !act.links.length;
  remember(links);
  remember(recent.links);

  const worth = recent.facets?.verdict?.read || 0;
  const unread = Object.values(recent.facets?.month || {}).reduce((a, b) => a + b, 0);
  $("now-sub").textContent = unread ? t("queueCount", unread, worth) : "";

  $("time").replaceChildren(...TIMES.map(([v, label]) =>
    h("button", {
      class: "tchip", type: "button", role: "radio", "aria-checked": String(state.minutes === v),
      onclick: () => { state.minutes = v; loadNow(); },
    }, label)));

  // Arriving: saved in the last 15 minutes.
  const fresh = recent.links.filter((l) => Date.now() - new Date(l.createdAt) < 15 * 60000);
  $("arriving").replaceChildren(...(fresh.length
    ? [h("div", { class: "arriving" }, h("b", {}, t("justArrived")),
        ...fresh.slice(0, 3).map((l) => h("span", {}, l.classifiedBy === "pending" ? h("span", { class: "dot" }) : "✓ ", titleOf(l))))]
    : []));

  const ranked = links.filter((l) => !fresh.some((f) => f.id === l.id && l.classifiedBy === "pending"));
  const first = ranked.slice(0, 3);
  const rest = ranked.slice(3);
  $("first").replaceChildren(...first.map(card));
  $("rest").replaceChildren(...rest.map(card));
  $("first-label").hidden = !first.length;
  $("rest-label").hidden = !rest.length;
  $("now-empty").hidden = links.length > 0 || fresh.length > 0;
  const emptyTitle = $("now-empty").querySelector("strong");
  emptyTitle.textContent = state.minutes && !links.length && unread ? t("nothingFits", state.minutes) : t("now.empty");
  if (state.minutes && !links.length && unread) $("now-empty").hidden = false;

  const n = needs.total;
  $("needs").hidden = !n;
  $("needs").textContent = t("needsText", n);
  return [...links, ...recent.links].some((l) => l.classifiedBy === "pending") || act.links.some((l) => l.deepStatus === "running");
}

// ---------- Library ----------
function libraryParams() {
  const p = new URLSearchParams({ limit: "500" });
  for (const [k, v] of Object.entries(state.filters)) if (v) p.set(k, v);
  if (state.filters.period === "older") p.set("to", new Date(Date.now() - 90 * DAY).toISOString());
  else if (state.filters.period) p.set("from", new Date(Date.now() - Number(state.filters.period) * DAY).toISOString());
  p.delete("period");
  if (state.q) p.set("q", state.q);
  return p;
}

const activeFilters = () => Object.entries(state.filters).filter(([k, v]) => v && !(k === "status" && v === "unread")).length;

async function loadLibrary() {
  if (state.triage) return loadTriage();
  $("triage").hidden = true;
  $("groups").hidden = false;
  const { links, total, facets } = await api(`/api/links?${libraryParams()}`);
  remember(links);
  state.facets = facets;
  const n = activeFilters();
  $("open-filters").textContent = n ? t("filterN", n) : t("filter");
  $("open-filters").classList.toggle("on", n > 0);
  for (const b of $("groupby").children) b.setAttribute("aria-selected", String(b.dataset.g === state.groupBy));
  $("bib-sub").textContent = t("libCount", total, t("libStatus")[state.filters.status || ""], n > 0);

  const groups = group(links);
  $("groups").replaceChildren(...groups.map(([name, items], i) =>
    h("details", { class: "group", open: i < 4 },
      h("summary", {}, name, h("span", { class: "count" }, String(items.length))),
      h("ol", { class: "list" }, items.map(card)))));
  $("bib-empty").hidden = links.length > 0;
  const waiting = (await api("/api/links?limit=1&brain=triage").catch(() => ({ total: 0 }))).total;
  const auto = (await api("/api/links?limit=1&brain=autodiscarded").catch(() => ({ total: 0 }))).total;
  const kept = (await api("/api/links?limit=1&brain=autokept").catch(() => ({ total: 0 }))).total;
  $("open-triage").textContent = t("brainTriage", waiting);
  $("open-triage").hidden = !waiting && !auto && !kept && !(await todayNudges()).length;
  return links.some((l) => l.classifiedBy === "pending");
}

// Server settings the page needs. If two tries fail, use this device's time zone and hide the brain button.
const readConfig = () => fetch("/api/config").then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); });
const config = readConfig().catch(readConfig).catch(() => ({})).then((c) => {
  state.brain = !!c.brain;
  return { timeZone: c.timeZone || undefined };
});

// ---------- Brain triage ----------
// Readings awaiting a decision and automatic decisions the owner can undo.
const needsDecision = (l) => l.brain?.reading && !l.brain.decision;

async function brainDecide(id, decision) {
  const { link } = await api(`/api/links/${id}/brain/decision`, { method: "POST", body: { decision } });
  state.cache.set(id, { ...(state.cache.get(id) || {}), ...link });
  return link;
}

async function todayNudges() {
  const { timeZone } = await config;
  const { nudges = [] } = await api("/api/brain/nudges?days=1").catch(() => ({}));
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone });
  const today = day.format(new Date());
  return nudges.filter(n => day.format(new Date(n.nudgedAt)) === today);
}

function nudgeCard(n) {
  return h("li", { class: "item" },
    h("div", { class: "item-main" },
      h("a", { class: "item-title", href: `#item=${n.id}` }, n.title || n.url),
      h("p", { class: "item-meta" }, t("brainFront", n.front), " · ", n.nudgeChannel === "whatsapp" ? "WhatsApp" : t("brainCard")),
      n.reason ? h("p", { class: "item-meta" }, t("brainReason", n.reason)) : null,
      n.url ? h("a", { class: "nudge-url", href: n.url, target: "_blank", rel: "noopener noreferrer" }, n.url) : null));
}

async function loadTriage() {
  const { links } = await api("/api/links?limit=500&brain=triage");
  remember(links);
  const todo = links.filter(needsDecision);
  const auto = (await api("/api/links?limit=500&brain=autodiscarded").catch(() => ({ links: [] }))).links;
  const kept = (await api("/api/links?limit=500&brain=autokept").catch(() => ({ links: [] }))).links;
  const nudges = await todayNudges();
  remember(auto);
  remember(kept);
  $("groups").hidden = true;
  $("bib-empty").hidden = true;
  $("triage").hidden = false;
  $("open-triage").hidden = false;
  $("open-triage").textContent = t("brainTriage", todo.length);
  $("bib-sub").textContent = t("brainSub", todo.length);
  const sections = ["keep", "discard", "nobasis"].map((kind) => {
    const items = todo.filter((l) => l.brain.suggestion === kind);
    if (!items.length) return null;
    let sure = false;
    return h("section", { class: "group" },
      h("h2", { class: "label" }, t("brainGroups")[kind], " ", h("span", { class: "count" }, String(items.length))),
      kind === "discard" ? h("button", {
        class: "ghostbtn", type: "button",
        onclick: async (e) => {
          if (!sure) { sure = true; e.target.textContent = t("brainDiscardAllSure", items.length); return; }
          e.target.disabled = true;
          for (const l of items) await brainDecide(l.id, "discard").catch((err) => toast(err.message));
          toast(t("toastBrainDiscard"));
          refresh();
        },
      }, t("brainDiscardAll", items.length)) : null,
      h("ol", { class: "list" }, items.map(triageCard)));
  });
  const group = (items, label, render) => h("section", { class: "group" },
    h("h2", { class: "label" }, t(label), " ", h("span", { class: "count" }, String(items.length))),
    h("ol", { class: "list" }, items.map(render)));
  // Today's recommendations come first, so nobody has to scroll the whole triage.
  if (nudges.length) sections.unshift(group(nudges, "brainNudgedGroup", nudgeCard));
  for (const [items, label] of [[kept, "brainKeptGroup"], [auto, "brainAutoGroup"]]) {
    if (items.length) sections.push(group(items, label, autoCard));
  }
  if (!todo.length && !auto.length && !kept.length && !nudges.length) sections.push(h("div", { class: "empty" }, h("p", {}, t("brainEmpty"))));
  $("triage").replaceChildren(...sections.filter(Boolean));
  return false;
}

// Undo either automatic decision.
function autoCard(l) {
  const capture = readerHelp(l, { brief: true });
  const undo = async () => {
    try { await brainDecide(l.id, ""); toast(t("toastBrainUndo")); refresh(); } catch (err) { toast(err.message); }
  };
  return h("li", { class: "item" },
    h("div", { class: "item-main" },
      h("a", { class: "item-title", href: l.url.startsWith("http") ? l.url : `#item=${l.id}`, target: "_blank", rel: "noopener noreferrer" }, titleOf(l)),
      capture ? h("p", { class: "item-why" }, capture) : null,
      l.brain?.decision === "keep" ? h("p", { class: "item-meta" }, t("brainFront", l.brain.front)) : null,
      l.brain?.reason ? h("p", { class: "item-meta" }, t("brainReason", l.brain.reason)) : null,
      h("div", { class: "d-actions" },
        h("button", { class: "ghostbtn", type: "button", onclick: undo }, t("brainUndo")))));
}

function triageCard(l) {
  const b = l.brain;
  const capture = readerHelp(l, { brief: true });
  const act = (decision, msg) => async () => {
    try { await brainDecide(l.id, decision); toast(msg); refresh(); } catch (err) { toast(err.message); }
  };
  return h("li", { class: "item" },
    h("div", { class: "item-main" },
      h("a", { class: "item-title", href: l.url.startsWith("http") ? l.url : `#item=${l.id}`, target: "_blank", rel: "noopener noreferrer" }, titleOf(l)),
      capture ? h("p", { class: "item-why" }, capture) : null,
      h("p", { class: "item-why" }, b.reading),
      b.keep?.length ? h("div", {}, h("strong", {}, t("brainWhatKeep")), h("ul", {}, b.keep.map((k) => h("li", {}, k)))) : null,
      b.reason ? h("p", { class: "item-meta" }, t("brainReason", b.reason)) : null,
      h("div", { class: "d-actions" },
        h("button", { class: "primary", type: "button", onclick: act("keep", t("toastBrainKeep")) }, t("brainKeepBtn")),
        h("button", { class: "ghostbtn", type: "button", onclick: act("discard", t("toastBrainDiscard")) }, t("brainDiscardBtn")))));
}

$("open-triage").onclick = () => { state.triage = !state.triage; loadLibrary(); };

// In an item: keep it in the Brain (even without a reading); shows when it was filed or discarded.
function brainBox(l) {
  const b = l.brain || {};
  const set = (decision, msg) => async () => {
    try { await brainDecide(l.id, decision); toast(msg); openDetail(l.id, { fresh: true }); refresh(); } catch (err) { toast(err.message); }
  };
  const undo = h("button", { class: "textbtn", type: "button", onclick: set("", t("toastBrainUndo")) }, t("brainUndo"));
  if (b.decision === "keep") {
    const automatic = b.decidedBy && b.decidedBy !== "owner";
    return h("div", { class: "d-box" },
      h("p", {}, b.filedAt ? t("brainFiled", fmtDate(b.filedAt)) : t("brainWaiting")),
      automatic ? h("p", {}, t("brainAutomatic", b.front)) : null,
      !automatic || Date.now() - Date.parse(b.decidedAt) <= 7 * DAY ? undo : null);
  }
  if (b.decision === "discard") return h("div", { class: "d-box" }, h("p", {}, t("brainDiscarded")), undo);
  if (!state.brain) return null; // no brain client on this server: nothing would file it
  return h("div", { class: "d-actions" }, h("button", { class: "ghostbtn", type: "button", onclick: set("keep", t("toastBrainKeep")) }, t("brainSave")));
}

function group(links) {
  const map = new Map();
  const add = (k, l) => { if (!map.has(k)) map.set(k, []); map.get(k).push(l); };
  if (state.groupBy === "project") {
    for (const l of links) add(topProject(l) || (l.analysis ? t("noProject") : t("notJudged")), l);
    const last = (k) => (k === t("notJudged") ? 2 : k === t("noProject") ? 1 : 0);
    return [...map].sort((a, b) => last(a[0]) - last(b[0]) || b[1].length - a[1].length);
  }
  if (state.groupBy === "date") {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const week = today - ((now.getDay() + 6) % 7) * DAY;
    const month = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    for (const l of links) {
      const at = new Date(l.createdAt).getTime();
      add(at >= today ? t("today") : at >= today - DAY ? t("yesterday") : at >= week ? t("thisWeek") : at >= month ? t("thisMonth")
        : fmtDate(l.createdAt, { month: "long", year: "numeric" }).replace(/^./, (c) => c.toUpperCase()), l);
    }
    return [...map];
  }
  for (const l of links) add(l.category || t("other"), l);
  return [...map].sort((a, b) => b[1].length - a[1].length);
}

// ---------- Filters ----------
// [key, title, options, counted]: counted filters only show options that have items.
const COUNTED = { status: false, verdict: true, period: false, length: true, type: true, needsContent: false };
const FILTERS = Object.entries(t("filters")).map(([key, [title, options]]) => [key, title, options, COUNTED[key]]);

function renderFilters(draft) {
  $("filter-body").replaceChildren(...FILTERS.map(([key, title, options, counted]) => {
    const counts = state.facets[key] || {};
    const entries = Object.entries(options).filter(([v]) => !counted || counts[v] || draft[key] === v);
    if (!entries.length) return null;
    return h("div", { class: "fgroup" }, h("h3", {}, title), h("div", { class: "opts" }, entries.map(([v, label]) =>
      h("button", {
        class: "opt", type: "button", "aria-pressed": String((draft[key] ?? "") === v),
        onclick: () => {
          draft[key] = draft[key] === v && key !== "status" ? "" : v;
          renderFilters(draft);
        },
      }, label, counted && counts[v] ? h("span", { class: "n" }, String(counts[v])) : null))));
  }));
}

let draft = {};
$("open-filters").onclick = () => {
  draft = { ...state.filters };
  renderFilters(draft);
  $("filters").showModal();
};
$("f-clear").onclick = () => { draft = { status: "unread" }; renderFilters(draft); };
$("f-apply").onclick = () => { state.filters = { ...draft }; $("filters").close(); loadLibrary(); };
$("clear-empty").onclick = () => { state.filters = { status: "unread" }; state.q = ""; $("q").value = ""; loadLibrary(); };
$("filters").addEventListener("click", (e) => { if (e.target === $("filters")) $("filters").close(); });

// ---------- Projects ----------
async function loadProjects() {
  const [{ projects }, data] = await Promise.all([api("/api/projects"), api(`/api/links?status=unread&limit=500${state.project ? `&project=${encodeURIComponent(state.project)}` : ""}`)]);
  remember(data.links);
  const box = $("projects");
  if (state.project) {
    const p = projects.find((x) => x.name === state.project);
    box.replaceChildren(
      h("button", { class: "back", type: "button", onclick: () => { state.project = ""; loadProjects(); } }, t("allProjects")),
      h("h2", { class: "label" }, state.project),
      p?.description ? h("p", { class: "sub" }, p.description) : null,
      data.links.length ? h("ol", { class: "list" }, data.links.map(card)) : h("p", { class: "empty" }, t("noProjectItems")),
    );
    return false;
  }
  const counts = data.facets.project || {};
  const active = projects.filter((p) => p.active).sort((a, b) => (counts[b.name] || 0) - (counts[a.name] || 0));
  box.replaceChildren(h("div", { class: "projlist" }, active.map((p) =>
    h("button", { class: "projrow", type: "button", onclick: () => { state.project = p.name; loadProjects(); } },
      h("span", { class: "pt" }, p.name, h("span", {}, counts[p.name] ? t("itemsN", counts[p.name]) : "")),
      h("span", { class: "pd" }, p.description)))));
  return false;
}

function readerHelp(l, { brief = false } = {}) {
  const r = l.readerStatus;
  if (r?.status === "partial") return t("readerPartial");
  if (l.hasText && ["error", "no-text"].includes(r?.status)) return t("readerInconclusive");
  if (brief || !l.needsContent) return "";
  const base = t("readerBase");
  if (!r) return t("readerNever", base);
  const why = t("readerWhy")[r.status] || t("readerError");
  return t("readerTried", fmtDate(r.at), why, base);
}

// ---------- Detail ----------
// ---------- Action plan ----------
let agents = null;
const loadAgents = async () => (agents ??= (await api("/api/agents").catch(() => ({ agents: [] }))).agents);

async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

async function recordAction(l, type, extra = {}) {
  const { link } = await api(`/api/links/${l.id}/actions`, { method: "POST", body: { type, ...extra } });
  state.cache.set(l.id, link);
  return link;
}

const sourceLine = (l) => (l.url.startsWith("http") ? l.url : l.title);

function sendTo(l) {
  const summary = [titleOf(l), l.summary].filter(Boolean);
  const status = h("p", { class: "d-meta", role: "status" });
  const share = async () => {
    status.textContent = "";
    const source = l.url.startsWith("http") ? l.url : l.file?.name || t("screenshot");
    const text = [l.deep?.shareMessage || summary.join("\n\n"), source].join("\n\n");
    try {
      if (navigator.share) await navigator.share({ title: titleOf(l), text });
      else {
        const copied = await copy(text);
        status.textContent = t(copied ? "copied" : "copyFailed");
        if (!copied) return;
      }
      recordAction(l, "share").catch(() => {});
    } catch (err) { if (err.name !== "AbortError") status.textContent = err.message; }
  };
  const row = h("div", { class: "plan-actions" },
    h("button", { class: "ghostbtn", type: "button", onclick: share }, t("actShare")));
  const steps = l.deep?.nextSteps || [];
  const initial = steps.find((s) => s.who === "assistant")?.action || steps[0]?.action || summary.join(" — ");
  loadAgents().then((names) => {
    for (const name of names) {
      row.append(h("button", {
        class: "ghostbtn", type: "button",
        onclick: async () => {
          const instruction = prompt(t("agentAsk", name), initial);
          if (instruction === null) return;
          try {
            await recordAction(l, "agent", { agent: name, instruction });
            toast(t("agentSent", name));
            if ($("detail").open && $("detail").dataset.id === l.id) openDetail(l.id, { fresh: true });
          } catch (err) { status.textContent = err.message; }
        },
      }, t("actAgent", name.replace(/^./, (c) => c.toUpperCase()))));
    }
  });
  const requests = (l.actions || []).filter((x) => x.type === "agent");
  return h("div", { class: "d-box" },
    h("details", {}, h("summary", { class: "textbtn strong" }, t("sendTo")), row, status),
    requests.length ? h("ul", { class: "requests" }, requests.map((r) => h("li", {},
      h("b", {}, `${r.agent.replace(/^./, (c) => c.toUpperCase())}: ${t("reqStatus")[r.status] || r.status}`), h("small", {}, r.instruction), r.result ? h("p", {}, r.result) : null))) : null);
}

function planActions(l) {
  const d = l.deep;
  const ask = (site, type) => async () => {
    const prompt = `${d.aiPrompt}\n\n${t("sourceLabel")}: ${sourceLine(l)}`;
    await copy(prompt); // the full prompt, in case the address cuts it
    const base = site === "claude" ? "https://claude.ai/new?q=" : "https://chatgpt.com/?q=";
    window.open(base + encodeURIComponent(prompt.slice(0, 1800)), "_blank", "noopener");
    toast(t("promptCopied"));
    recordAction(l, type).catch(() => {});
  };
  const copyTask = async () => {
    await copy(`# ${d.task.title}\n\n${d.task.body}\n\n${t("sourceLabel")}: ${sourceLine(l)}`);
    toast(t("taskCopied"));
    recordAction(l, "copy-task").catch(() => {});
  };
  const row = h("div", { class: "plan-actions" },
    h("button", { class: "ghostbtn", type: "button", onclick: ask("claude", "ask-claude") }, t("actClaude")),
    h("button", { class: "ghostbtn", type: "button", onclick: ask("chatgpt", "ask-chatgpt") }, t("actChatGPT")),
    h("button", { class: "ghostbtn", type: "button", onclick: copyTask }, t("actTask")));
  loadNotionState().then((n) => {
    if (!n.connected) return;
    row.prepend(h("button", {
      class: "ghostbtn", type: "button",
      onclick: async (e) => {
        e.target.disabled = true;
        try {
          const { url, link } = await api(`/api/links/${l.id}/notion`, { method: "POST" });
          state.cache.set(l.id, link);
          toast(t("notionCreated"));
          window.open(url, "_blank", "noopener");
          openDetail(l.id, { fresh: true });
        } catch (err) { toast(err.message); e.target.disabled = false; }
      },
    }, t("actNotion")));
  });
  return row;
}

function planBox(l) {
  const d = l.deep;
  const title = h("h3", {}, t("planTitle"));
  if (l.deepStatus === "running") {
    setTimeout(() => pollPlan(l.id), 4000);
    return h("div", { class: "d-box" }, title, h("p", { class: "item-why" }, h("span", { class: "dot" }), t("planRunning")));
  }
  if (!d) {
    const err = { "no-text": t("planNoText"), refused: t("planRefused"), failed: t("planFailed") }[l.deepStatus];
    return h("div", { class: "d-box" }, title,
      h("p", { class: "d-meta" }, err || t("planHint")),
      h("button", {
        class: "primary", type: "button",
        onclick: async () => {
          try {
            await api(`/api/links/${l.id}/deep`, { method: "POST" });
            state.cache.set(l.id, { ...l, deepStatus: "running" });
            openDetail(l.id);
          } catch (e) { toast(e.message); }
        },
      }, t("planRun")));
  }
  const level = (v) => t("level")[v] || v;
  const notionPages = (l.actions || []).filter((x) => x.type === "notion" && x.url);
  return h("div", { class: "d-box plan" }, title,
    h("ul", { class: "takeaways" }, d.takeaways.map((x) => h("li", {}, x.point, h("small", {}, x.evidence)))),
    d.applications.length ? h("div", {}, h("h4", {}, t("planWhere")),
      ...d.applications.map((x) => h("div", { class: "appl" },
        h("b", {}, x.project), h("span", { class: "chips" }, h("span", { class: `pill ${x.value === "high" ? "read" : x.value === "medium" ? "maybe" : "skip"}` }, t("valueLabel", level(x.value))), h("span", { class: "pill neutral" }, t("effortLabel", level(x.effort)))),
        h("p", {}, x.whatChanges), h("p", { class: "d-meta" }, h("strong", {}, t("firstStep")), x.firstStep)))) : h("p", { class: "d-meta" }, t("planNoProject")),
    d.nextSteps.length ? h("div", {}, h("h4", {}, t("planNext")), h("ol", {}, d.nextSteps.map((s) => h("li", {}, s.action, h("small", {}, ` · ${t("who")[s.who] || s.who} · ${level(s.effort)}`))))) : null,
    d.caveats.length ? h("details", { class: "caveats" }, h("summary", {}, t("planCaveats")), h("ul", {}, d.caveats.map((c) => h("li", {}, c)))) : null,
    planActions(l),
    notionPages.length ? h("p", {}, ...notionPages.map((x) => h("a", { href: x.url, target: "_blank", rel: "noopener", class: "textbtn" }, t("openNotion")))) : null,
    stageRow(l),
    h("p", { class: "d-meta" }, t("planMeta", fmtDate(d.at), d.auto ? t("planAuto") : ""), " · ",
      h("button", {
        class: "textbtn", type: "button",
        onclick: async () => {
          if (!confirm(t("planRedoAsk"))) return;
          try {
            await api(`/api/links/${l.id}/deep`, { method: "POST" });
            state.cache.set(l.id, { ...l, deepStatus: "running" });
            openDetail(l.id, { fresh: true });
          } catch (e) { toast(e.message); }
        },
      }, t("planRedo"))));
}

function stageRow(l) {
  if (l.stage === "applied" || l.stage === "dropped") {
    return h("div", { class: "stage done" },
      h("p", {}, h("strong", {}, t("stageLabel")[l.stage]), l.outcome ? ` · ${l.outcome}` : ""),
      h("button", { class: "textbtn", type: "button", onclick: () => setStage(l, "acting") }, t("reopen")));
  }
  return h("div", { class: "stage" },
    h("button", { class: "primary", type: "button", onclick: () => {
      const outcome = prompt(t("outcomeAsk"));
      if (outcome !== null) setStage(l, "applied", outcome);
    } }, t("markApplied")),
    h("button", { class: "textbtn", type: "button", onclick: () => setStage(l, "dropped") }, t("drop")));
}

async function setStage(l, stage, outcome) {
  const { link } = await api(`/api/links/${l.id}`, { method: "PATCH", body: { stage, ...(outcome !== undefined ? { outcome } : {}) } });
  state.cache.set(l.id, link);
  toast(t("stageLabel")[stage] || t("saved"));
  openDetail(l.id);
}

async function pollPlan(id) {
  if (!$("detail").open) return;
  const { link } = await api(`/api/links/${id}`).catch(() => ({}));
  if (!link) return;
  state.cache.set(id, link);
  if ($("detail").dataset.id === id) openDetail(id, { fresh: true });
}

// Shows the copy already loaded at once, then the latest from the server (agent replies, a finished plan).
async function openDetail(id, { fresh = false } = {}) {
  await config;
  const l = state.cache.get(id);
  if (!l) return;
  if (!fresh) {
    api(`/api/links/${id}`).then(({ link }) => {
      const before = JSON.stringify(state.cache.get(id));
      const { content, pageText, ...rest } = link;
      state.cache.set(id, rest);
      if ($("detail").open && $("detail").dataset.id === id && JSON.stringify(rest) !== before) openDetail(id, { fresh: true });
    }).catch(() => {});
  }
  const a = l.analysis;
  const dlg = $("detail");
  let confirmDelete = false;
  const cats = [...new Set([...(state.categories || []).map((c) => c.name), l.category])].sort((x, y) => x.localeCompare(y));
  const isLink = l.url.startsWith("http");
  const capture = readerHelp(l);
  const resolveCapture = (patch) => async (event) => {
    const row = event.currentTarget.parentElement;
    for (const button of row.children) button.disabled = true;
    try {
      const { link } = await api(`/api/links/${id}`, { method: "PATCH", body: patch });
      state.cache.set(id, link);
      if (dlg.open && dlg.dataset.id === id) dlg.close();
      refresh();
    } catch (err) {
      for (const button of row.children) button.disabled = false;
      toast(err.message);
    }
  };

  const body = h("div", { class: "d" },
    h("div", { class: "d-top" },
      h("h2", { id: "d-title" }, titleOf(l)),
      h("span", { class: "d-meta" }, [l.file ? l.file.name : domain(l.url), l.readingMinutes && `${l.readingMinutes} min`, t("contentType")[l.contentType] || l.contentType,
        t("savedOn", fmtDate(l.createdAt))].filter(Boolean).join(" · "))),
    h("div", { class: "d-actions" },
      isLink ? h("a", { class: "primary full", href: l.url, target: "_blank", rel: "noopener noreferrer" }, t("open")) : null,
      l.file ? h("a", { class: isLink ? "ghostbtn" : "primary full", href: `/files/${l.id}`, target: "_blank", rel: "noopener" }, t("openFile", fileLabel(l), MB(l.file.size))) : null,
      h("button", { class: "ghostbtn", type: "button", onclick: () => { dlg.close(); setStatus(id, l.status === "unread" ? "read" : "unread"); } },
        l.status === "unread" ? t("markRead") : t("backToQueue")),
      h("button", { class: "ghostbtn", type: "button", onclick: () => { dlg.close(); setStatus(id, "archived"); } }, t("archive"))),
    capture ? h("p", { class: "info" }, capture) : null,
    l.readerStatus?.status === "partial" || (l.needsContent && l.rereadRequestedAt && l.hasContent) ? h("div", { class: "d-actions" },
      h("button", { class: "ghostbtn", type: "button", onclick: resolveCapture({ acceptCapture: true }) }, t("acceptCapture")),
      h("button", { class: "ghostbtn", type: "button", onclick: resolveCapture({ needsContent: true }) }, t("reread"))) : null,
    a ? h("div", { class: "d-box" },
      h("h3", {}, t("worthTime")),
      h("p", { class: `verdict-big ${a.verdict}` }, t("verdictLine", VERDICT[a.verdict], t("priority")[a.priority] || a.priority)),
      h("p", {}, a.reason),
      a.action ? h("p", {}, h("strong", {}, t("suggestedAction")), a.action) : null,
      a.basis === "title" ? h("p", { class: "d-meta" }, t("titleOnly")) : null) : null,
    sendTo(l),
    planBox(l),
    a && a.projects.some((p) => p.score >= 20) ? h("div", { class: "d-box" },
      h("h3", {}, t("forProjects")),
      h("div", { class: "bars" }, a.projects.filter((p) => p.score >= 20).map((p) =>
        h("div", { class: "bar" }, h("b", {}, p.name), h("span", { class: "sc" }, `${p.score}`),
          h("span", { class: "track" }, h("i", { style: `width:${p.score}%` })), h("span", { class: "why" }, p.why))))) : null,
    l.summary || l.tags?.length || l.note ? h("div", { class: "d-box" },
      h("h3", {}, t("about")),
      l.summary ? h("p", {}, l.summary) : null,
      l.note ? h("p", { class: "d-meta" }, t("yourNote", l.note)) : null,
      l.tags?.length ? h("div", { class: "tags" }, l.tags.map((tag) => h("span", {}, tag))) : null) : null,
    brainBox(l),
    h("div", { class: "d-more" },
      h("label", {}, t("topic"),
        h("select", {
          id: "d-cat",
          onchange: async (e) => {
            await api(`/api/links/${id}`, { method: "PATCH", body: { category: e.target.value, subtopic: "" } });
            toast(t("movedTo", e.target.value));
            refresh();
          },
        }, cats.map((c) => h("option", { value: c, selected: c === l.category }, c)))),
      h("button", {
        class: "textbtn", type: "button",
        onclick: async (e) => {
          e.target.textContent = t("judging");
          try {
            const { link } = await api(`/api/links/${id}/analyze`, { method: "POST" });
            state.cache.set(id, link);
            openDetail(id);
          } catch (err) { toast(err.message); e.target.textContent = t("judgeAgain"); }
        },
      }, a ? t("judgeAgain") : t("judgeNow")),
      h("button", {
        class: "textbtn danger", type: "button",
        onclick: async (e) => {
          if (!confirmDelete) { confirmDelete = true; e.target.textContent = t("tapToDelete"); return; }
          await api(`/api/links/${id}`, { method: "DELETE" });
          dlg.close();
          toast(t("deleted"));
          refresh();
        },
      }, t("del"))),
    h("button", { class: "ghostbtn", type: "button", onclick: () => dlg.close() }, t("close")));
  $("detail-body").replaceChildren(body);
  dlg.dataset.id = id;
  if (!dlg.open) dlg.showModal();
}
$("detail").addEventListener("click", (e) => { if (e.target === $("detail")) $("detail").close(); });

// ---------- Add ----------
$("fab").onclick = () => { $("add-url").value = ""; $("add").showModal(); $("add-url").focus(); };
$("add-form").addEventListener("submit", async (e) => {
  if (e.submitter?.value !== "save") return;
  e.preventDefault();
  try {
    const { duplicate } = await api("/api/links", { method: "POST", body: { url: $("add-url").value, source: "web" } });
    $("add").close();
    toast(duplicate ? t("alreadySaved") : t("savedAnalyzing"));
    go("now");
  } catch (err) { toast(err.message); }
});

// ---------- More ----------
async function loadMore() {
  const { hasPassword } = await api("/api/password");
  $("pw-status").textContent = hasPassword ? t("pwSet") : t("pwUnset");
  loadDevices();
  loadMail();
  loadNotion();
  const { keySource, keyHint } = await api("/api/settings");
  $("key-status").textContent = keySource ? t("keySet", keyHint) : t("keyUnset");
  return false;
}

async function loadDevices() {
  const list = $("dev-list");
  try {
    const { devices } = await api("/api/devices");
    $("dev-status").textContent = t("devCount", devices.length);
    list.replaceChildren(...devices.map((d) => {
      const li = document.createElement("li");
      const info = document.createElement("span");
      const used = d.lastUsedAt ? t("devUsed", fmtDate(d.lastUsedAt)) : t("devUnused");
      info.append(Object.assign(document.createElement("b"), { textContent: d.name }),
        Object.assign(document.createElement("small"), { textContent: t("devConnected", fmtDate(d.createdAt), used) }));
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "textbtn";
      btn.textContent = t("revoke");
      btn.addEventListener("click", async () => {
        if (!confirm(t("revokeConfirm", d.name))) return;
        try {
          await api(`/api/devices/${d.id}`, { method: "DELETE" });
          toast(t("revoked"));
          loadDevices();
        } catch (err) { toast(t("notRevoked", err.message)); }
      });
      li.append(info, btn);
      return li;
    }));
  } catch (err) {
    $("dev-status").textContent = t("loadFailed", err.message);
  }
}

// ---------- Notion ----------
let notion = null;
const loadNotionState = async () => (notion ??= await api("/api/notion").catch(() => ({ connected: false })));

async function loadNotion() {
  notion = null;
  const n = await loadNotionState();
  $("notion-status").textContent = n.connected ? t("notionOn", n.title) : t("notionOff");
}
$("notion-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const token = $("notion-token").value.trim();
  const database = $("notion-db").value.trim();
  if (!token && !database) return toast(t("notionFill"));
  $("notion-status").textContent = t("notionTesting");
  try {
    notion = await api("/api/notion", { method: "PUT", body: { token, database } });
    $("notion-token").value = $("notion-db").value = "";
    $("notion-status").textContent = t("notionOn", notion.title);
    toast(t("notionDone"));
  } catch (err) {
    $("notion-status").textContent = t("notSaved", err.message);
  }
});

// ---------- Email senders ----------
function row(main, sub, ...buttons) {
  const li = document.createElement("li");
  const info = document.createElement("span");
  info.append(Object.assign(document.createElement("b"), { textContent: main }));
  if (sub) info.append(Object.assign(document.createElement("small"), { textContent: sub }));
  const actions = document.createElement("span");
  actions.className = "rowactions";
  for (const [label, fn, cls] of buttons) {
    const b = Object.assign(document.createElement("button"), { type: "button", className: cls || "textbtn", textContent: label });
    b.addEventListener("click", fn);
    actions.append(b);
  }
  li.append(info, actions);
  return li;
}

async function loadMail(data) {
  try {
    const { address, senders, fixed, pending } = data || (await api("/api/email-senders"));
    if (address !== undefined) {
      $("mail-addr").hidden = !address;
      $("mail-addr").textContent = address ? t("mailAddress", address) : "";
    }
    const save = async (list) => loadMail(await api("/api/email-senders", { method: "PUT", body: { senders: list } }));
    $("mail-list").replaceChildren(
      ...fixed.map((a) => row(a, t("mailFixed"))),
      ...senders.filter((a) => !fixed.includes(a)).map((a) => row(a, "", [t("remove"), () => save(senders.filter((x) => x !== a))])),
    );
    $("pending-h").hidden = !pending.length;
    $("pending-list").replaceChildren(...pending.map((m) => row(m.name || m.from, `${m.subject || t("noSubject")} · ${fmtDate(m.at)}`,
      [t("approve"), async () => { const r = await api(`/api/email-senders/pending/${m.id}`, { method: "POST", body: { approve: true } }); toast(t("approved", m.from)); loadMail({ ...r, fixed }); }, "textbtn strong"],
      [t("discard"), async () => { const r = await api(`/api/email-senders/pending/${m.id}`, { method: "POST", body: { approve: false } }); loadMail({ ...r, fixed }); }])));
    $("mail-form").onsubmit = async (e) => {
      e.preventDefault();
      const a = $("mail-input").value.trim().toLowerCase();
      if (!a) return;
      try { await save([...senders, a]); $("mail-input").value = ""; } catch (err) { toast(t("notSaved", err.message)); }
    };
  } catch (err) {
    toast(t("loadFailed", err.message));
  }
}

$("pw-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pw = $("pw-input").value;
  if (pw !== $("pw-confirm").value) return toast(t("pwMismatch"));
  try {
    await api("/api/password", { method: "PUT", body: { password: pw } });
    $("pw-input").value = $("pw-confirm").value = "";
    toast(t("pwSaved"));
    loadMore();
  } catch (err) {
    toast(t("notSaved", err.message));
  }
});

$("key-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const key = $("key-input").value.trim();
  if (!key) return toast(t("keyPasteFirst"));
  $("key-status").textContent = t("keyTesting");
  try {
    await api("/api/settings", { method: "PUT", body: { anthropicKey: key } });
    $("key-input").value = "";
    toast(t("keySaved"));
    loadMore();
  } catch (err) {
    $("key-status").textContent = t("notSaved", err.message);
  }
});

// ---------- Navigation ----------
const LOADERS = { now: loadNow, library: loadLibrary, projects: loadProjects, more: loadMore };
// Old Portuguese hashes keep working for installed apps and bookmarks.
const OLD_TABS = { agora: "now", biblioteca: "library", projetos: "projects", mais: "more" };

function go(tab) {
  // "#item=<id>": a link back from a Notion task or a message opens that item.
  const item = /^item=([0-9a-f-]{36})$/.exec(tab || "");
  if (item) {
    tab = "now";
    api(`/api/links/${item[1]}`).then(({ link }) => { state.cache.set(link.id, link); openDetail(link.id, { fresh: true }); }).catch((err) => toast(err.message));
  }
  tab = OLD_TABS[tab] || tab;
  if (!LOADERS[tab]) tab = "now";
  state.tab = tab;
  for (const s of document.querySelectorAll(".tab")) s.hidden = s.id !== `tab-${tab}`;
  for (const a of document.querySelectorAll(".tabbar a")) {
    if (a.dataset.tab === tab) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
  $("fab").hidden = tab === "more";
  if (location.hash.slice(1) !== tab) history.replaceState(null, "", `#${tab}`);
  refresh();
}

async function refresh() {
  try {
    if (!state.categories.length) state.categories = (await api("/api/categories")).categories;
    const pending = await LOADERS[state.tab]();
    clearTimeout(refresh.t);
    if (pending) refresh.t = setTimeout(refresh, 3000);
  } catch (err) {
    if (err.message !== t("loginNeeded")) toast(err.message);
  }
}

for (const b of $("groupby").children) b.onclick = () => { state.groupBy = b.dataset.g; loadLibrary(); };
let qt;
$("q").addEventListener("input", (e) => { clearTimeout(qt); qt = setTimeout(() => { state.q = e.target.value.trim(); loadLibrary(); }, 200); });
$("needs").onclick = () => { state.filters = { status: "unread", needsContent: "1" }; go("library"); };
window.addEventListener("hashchange", () => go(location.hash.slice(1)));

// Messages coming back from Share.
const qs = new URLSearchParams(location.search);
const MSG = t("shareErrors");
if (qs.get("saved")) toast(qs.get("dup") ? t("alreadySaved") : qs.get("screenshot") ? t("screenshotSaved") : qs.get("file") ? t("fileSaved") : t("savedAnalyzing"));
if (MSG[qs.get("error")]) toast(MSG[qs.get("error")]);
if (qs.toString()) history.replaceState(null, "", `/${qs.get("saved") ? "#now" : location.hash}`);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
go(location.hash.slice(1) || "now");
