// Optional browser check. Needs Playwright in NODE_PATH. Run from the root: node scripts/check-ui.cjs [chromium].
const { chromium } = require("playwright");
const { readFileSync } = require("node:fs");
const assert = require("node:assert/strict");

const url = "https://" + ("site".repeat(15) + ".").repeat(3) + "example.org/" + "x".repeat(250);
const item = { id: "1", title: "Título".repeat(50), url, summary: "Resumo", category: "Other", status: "unread", createdAt: "2026-12-15" };
const partial = { ...item, id: "2", title: "Parcial", url: "https://example.org", readerStatus: { status: "partial" } };
const waiting = { ...partial, brain: { reading: "Leitura", suggestion: "discard", keep: ["Fonte: github.com/example/a-repository-with-a-really-quite-long-name"] } };
const kept = { ...item, brain: { decision: "keep", front: "a".repeat(60), reason: "b".repeat(120) } };
const planned = { ...partial, id: "3", readerStatus: null, deep: { shareMessage: "Plano", nextSteps: [{ who: "assistant", action: "Analisar" }], takeaways: [], applications: [], caveats: [] } };
const screenshot = { ...item, id: "4", title: "Imagem", url: "print:local", summary: "" };
const items = [item, partial, planned, screenshot];

async function check(browser, lang, width) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: "block" });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (err) => { throw err; });
  await page.clock.setFixedTime(new Date("2026-12-21T00:30:00Z")); // Still Dec 20 in the test time zone (America/Sao_Paulo).
  const nudge = { ...item, front: "f".repeat(60), reason: "r".repeat(400), nudgeChannel: "whatsapp", nudgedAt: "2026-12-20T12:00:00Z" };
  const actions = [];
  await page.route("**/*", (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === "/") return route.fulfill({ contentType: "text/html",
      body: readFileSync("public/index.html", "utf8").replace('lang="en"', 'lang="' + lang + '"') });
    if (["/app.js", "/app.css", "/i18n.js"].includes(pathname)) return route.fulfill({ path: "public" + pathname });
    if (pathname.endsWith("/actions")) {
      const action = route.request().postDataJSON();
      actions.push([pathname, action]);
      const link = items.find(l => pathname === "/api/links/" + l.id + "/actions");
      return route.fulfill({ json: { link: { ...link, actions: [{ ...action, status: "pending" }] } } });
    }
    if (pathname === "/api/brain/nudges") return route.fulfill({ json: { nudges: [
      nudge, { ...nudge, id: "2", nudgeChannel: "card", title: "Outro" },
      { ...nudge, title: "Yesterday", nudgedAt: "2026-12-19T22:00:00Z" },
    ] } });
    const brain = searchParams.get("brain");
    const links = brain === "autokept" ? [kept] : brain === "triage" ? [waiting] : brain ? [] : items;
    return route.fulfill({ json: { links, total: links.length, link: items.find(l => pathname === "/api/links/" + l.id),
      categories: [], devices: [], senders: [], fixed: [], pending: [{ name: "Exemplo", subject: "x".repeat(120) }], agents: ["alfa", "beta"] } });
  });
  const failures = [];
  async function measure(name, selector) {
    const data = await page.locator(selector).evaluate((root) => {
      const widest = [...root.querySelectorAll("*")].sort((a, b) => b.offsetWidth - a.offsetWidth).slice(0, 3)
        .map(e => (e.id || e.className || e.tagName) + "=" + e.offsetWidth);
      return { doc: document.documentElement.scrollWidth, viewport: innerWidth, local: root.scrollWidth, available: root.clientWidth, widest };
    });
    console.log(lang, width, name, data.doc, data.local + "/" + data.available, data.widest.join(" "));
    if (data.doc > data.viewport || data.local > data.available) failures.push(name);
  }
  const pt = lang === "pt-BR";
  await page.goto("https://voler.invalid/#library");
  await page.waitForSelector("#open-triage");
  await measure("Biblioteca", "#tab-library");
  for (const [i, name] of ["Longa", "Parcial"].entries()) {
    await page.locator("#groups .item-main").nth(i).click();
    await page.waitForSelector("#detail[open]");
    if (i) {
      for (const name of pt ? ["Aceitar como está", "Reler"] : ["Accept as is", "Read again"]) {
        assert.ok(await page.getByRole("button", { name, exact: true }).isVisible());
      }
    }
    await measure(name, "#detail");
    await page.keyboard.press("Escape");
  }
  for (const [i, link] of [[0, item], [2, planned]]) {
    await page.locator("#groups .item-main").nth(i).click();
    await page.getByText(pt ? "Mandar para…" : "Send to…", { exact: true }).click();
    const share = page.getByRole("button", { name: pt ? "Compartilhar" : "Share", exact: true });
    await page.evaluate(native => {
      Object.defineProperty(navigator, "share", { configurable: true, value: native ? ({text}) => window.shared = text : undefined });
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: text => window.copied = text } });
    }, width === 390);
    assert.equal(await page.locator("#detail").evaluate(el => el.scrollWidth <= el.clientWidth), true);
    const sent = page.waitForResponse(r => r.url().endsWith("/actions"));
    await share.click();
    await sent;
    assert.equal(await page.evaluate(() => window.shared || window.copied),
      (i ? "Plano" : item.title + "\n\nResumo") + "\n\n" + link.url);
    assert.deepEqual(actions.pop(), ["/api/links/" + link.id + "/actions", { type: "share" }]);
    const prefix = pt ? "Mandar para " : "Send to ";
    const agents = page.getByRole("button", { name: new RegExp("^" + prefix) });
    await agents.first().waitFor();
    assert.deepEqual(await agents.allTextContents(), [prefix + "Alfa", prefix + "Beta"]);
    page.once("dialog", dialog => dialog.dismiss());
    await agents.first().click();
    assert.equal(actions.length, 0);
    let instruction;
    page.once("dialog", dialog => {
      instruction = dialog.defaultValue();
      return dialog.accept("Conferir");
    });
    const requested = page.waitForResponse(r => r.url().endsWith("/actions"));
    await agents.last().click();
    await requested;
    assert.equal(instruction, i ? "Analisar" : item.title + " — Resumo");
    assert.deepEqual(actions.pop(), ["/api/links/" + link.id + "/actions", { type: "agent", agent: "beta", instruction: "Conferir" }]);
    assert.equal(actions.length, 0);
    await page.locator("#detail .requests").getByText("Conferir").waitFor();
    await page.keyboard.press("Escape");
  }
  await page.locator("#groups .item-main").last().click();
  await page.getByText(pt ? "Mandar para…" : "Send to…", { exact: true }).click();
  const copied = page.waitForResponse(r => r.url().endsWith("/actions"));
  await page.getByRole("button", { name: pt ? "Compartilhar" : "Share", exact: true }).click();
  await copied;
  assert.equal(await page.evaluate(() => window.shared || window.copied), "Imagem\n\n" + (pt ? "captura de tela" : "screenshot"));
  actions.pop();
  await page.keyboard.press("Escape");
  await page.locator("#groups .item-main").first().click();
  await page.getByText(pt ? "Mandar para…" : "Send to…", { exact: true }).click();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "share", { configurable: true, value: undefined });
    navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
  });
  await page.getByRole("button", { name: pt ? "Compartilhar" : "Share", exact: true }).click();
  await page.locator("#detail").getByRole("status").filter({ hasText: pt ? "Não foi possível copiar o texto." : "Could not copy the text." }).waitFor();
  assert.equal(actions.length, 0);
  await page.keyboard.press("Escape");
  await page.click("#open-triage");
  await page.getByText(pt ? /Guardados sozinhos/ : /Kept by itself/).waitFor();
  await page.getByRole("button", { name: pt ? "Rejeitar e arquivar" : "Reject and archive", exact: true }).waitFor();
  const group = page.locator("#triage section").filter({ hasText: pt ? "Recomendados hoje" : "Recommended today" });
  assert.equal(await group.count(), 1, "today's recommendations");
  assert.equal(await group.locator("li").count(), 2);
  const text = await group.innerText();
  for (const field of [nudge.front, nudge.reason, url, "WhatsApp", pt ? "Cartão" : "Card"]) assert.ok(text.includes(field));
  assert.ok(!text.includes("Yesterday"));
  // Recommendations come first.
  assert.match(await page.locator("#triage section.group").first().innerText(), pt ? /Recomendados hoje/i : /Recommended today/i);
  await measure("Triagem", "#tab-library");
  await page.click('[data-tab="more"]');
  await page.waitForSelector("#pending-list li");
  await measure("Mais", "#tab-more");
  await page.close();
  return failures;
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.argv[2] });
  try {
    const failures = [];
    for (const lang of ["en", "pt-BR"]) for (const width of [390, 1280]) failures.push(...await check(browser, lang, width));
    assert.deepEqual(failures, []);
  } finally { await browser.close(); }
})();
