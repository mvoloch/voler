import { test } from "node:test";
import assert from "node:assert/strict";
import { fitWhatsApp, markdownToWhatsApp, savedMessage, suggestMessage, digestMessage, WHATSAPP_LIMIT } from "../src/whatsapp.js";

test("converts Markdown to WhatsApp formatting", () => {
  const md = "# Week\n- **AI**: [Article](https://a.com/x)\n\n\n* other";
  assert.equal(markdownToWhatsApp(md), "*Week*\n• *AI*: Article https://a.com/x\n\n• other");
});

test("never exceeds the WhatsApp limit, counting emoji as 2", () => {
  const big = Array.from({ length: 600 }, (_, i) => `line ${i} 🚀`).join("\n");
  const out = fitWhatsApp(big, { moreUrl: "https://x.com/agent.html" });
  assert.ok(out.length <= WHATSAPP_LIMIT, String(out.length));
  assert.match(out, /continues: https:\/\/x\.com\/agent\.html\)$/);
  assert.equal(fitWhatsApp("short"), "short");
});

const link = { title: "Agents", url: "https://a.com", category: "AI", subtopic: "Agents", readingMinutes: 7, classifiedBy: "m" };

test("confirmation, suggestion and digest messages in English", () => {
  assert.equal(savedMessage([{ link, duplicate: false }]), "Saved:\n• Agents (7 min)\n  in AI > Agents");
  assert.match(savedMessage([{ link, duplicate: true }, { link: { ...link, classifiedBy: "pending" }, duplicate: false }]), /Saved 2 links:\n• Already saved: Agents\n• Agents \(7 min\)\n  classifying/);
  const judged = { ...link, analysis: { verdict: "read", priority: "high", projects: [{ name: "Alpha", score: 80 }], action: "Try it" } };
  assert.match(savedMessage([{ link: judged, duplicate: false }]), /Worth reading \(high\): Alpha\n  Action: Try it/);
  assert.match(suggestMessage([{ ...link, reason: "dated" }], 10), /^For 10 min:\n\n1\. \*Agents\* \(7 min\)\nhttps:\/\/a\.com\n_dated_$/);
  assert.equal(suggestMessage([], 5), "Nothing in your queue fits 5 min.");
  assert.match(digestMessage({ at: "2026-11-09T11:00:00Z", markdown: "## Highlights\n- x" }), /^\*Reading digest \(11\/9\/2026\)\*\n\n\*Highlights\*\n• x$/);
});

test("the same messages in Brazilian Portuguese", () => {
  const lang = "pt-BR";
  assert.equal(savedMessage([{ link, duplicate: false }], { lang }), "Salvo:\n• Agents (7 min)\n  em AI > Agents");
  const judged = { ...link, analysis: { verdict: "read", priority: "high", projects: [{ name: "Alpha", score: 80 }], action: "" } };
  assert.match(savedMessage([{ link: judged, duplicate: false }], { lang }), /Vale ler \(alta\): Alpha/);
  assert.equal(suggestMessage([], 5, { lang }), "Nada na fila cabe em 5 min.");
  assert.match(digestMessage({ at: "2026-11-09T11:00:00Z", markdown: "x" }, "", { lang }), /^\*Resumo de leituras \(09\/11\/2026\)\*/);
});

test("long titles are cut and a reason that only repeats the minutes is dropped", () => {
  const l = { title: "x".repeat(200), url: "https://a.com", category: "AI", readingMinutes: 2, classifiedBy: "m", reason: "2 min" };
  const out = suggestMessage([l], 10);
  assert.ok(!out.includes("_2 min_"));
  assert.match(out, /x{89}…\*/);
  assert.equal(suggestMessage([{ ...l, title: "T", reason: "dated, loses value soon, 2 min" }], 10), "For 10 min:\n\n1. *T* (2 min)\nhttps://a.com\n_dated, loses value soon_");
});
