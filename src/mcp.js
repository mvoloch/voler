// MCP server: any compatible agent (Claude, Claude Code, ChatGPT and others) can save,
// search and query the reading list. Stateless: every request builds a fresh server.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { extractUrls, suggest, STATUSES, CONTENT_TYPES, VERDICTS } from "./store.js";
import { listRequests, completeRequest } from "./actions.js";

export function createMcpHandler(store, pipeline, { notionTask } = {}) {
  const json = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
  const compact = (l) => ({
    id: l.id, url: l.url, title: l.title, summary: l.summary, category: l.category, subtopic: l.subtopic,
    type: l.contentType, intent: l.intent, timeliness: l.timeliness, minutes: l.readingMinutes,
    tags: l.tags, status: l.status, saved: l.createdAt, published: l.publishedAt, note: l.note, source: l.source,
    needs_text: l.needsContent,
    analysis: l.analysis ? { verdict: l.analysis.verdict, priority: l.analysis.priority, reason: l.analysis.reason, action: l.analysis.action, projects: l.analysis.projects.filter((x) => x.score >= 50) } : null,
  });

  function build(client) {
    const source = client === "owner" ? "mcp" : client;
    const server = new McpServer({ name: "voler", version: "0.5.0" });

    server.registerTool("save_link", {
      title: "Save link",
      description: "Saves every link in the text (one or several) to the reading list. Each is sorted by topic and judged against the user's projects within seconds. Use it when the person sends a link to read later.",
      inputSchema: {
        text: z.string().describe("A URL, or a text/message containing one or more URLs"),
        note: z.string().optional().describe("Why it is worth reading, context"),
      },
    }, async ({ text, note }) => {
      const urls = extractUrls(text);
      if (!urls.length) return { ...json({ error: "no URL found" }), isError: true };
      const saved = [];
      for (const url of urls) {
        const { link, duplicate } = await pipeline.saveLink({ url, note, source });
        saved.push({ duplicate, ...compact(link) });
      }
      return json({ saved });
    });

    server.registerTool("suggest_reading", {
      title: "Suggest what to read now",
      description: "Picks what to read now among unread items. Favors what fits the available time, high-priority verdicts, and dated content that is aging. Each item comes with the reason.",
      inputSchema: {
        minutes: z.number().int().min(1).max(240).optional().describe("Available time in minutes"),
        category: z.string().optional().describe("Restrict to one topic"),
        limit: z.number().int().min(1).max(10).optional(),
      },
    }, async ({ minutes, category, limit }) => {
      const picks = suggest(store.links, { minutes, category, limit: limit || 3 });
      return json(picks.map((l) => ({ ...compact(l), reason: l.reason })));
    });

    server.registerTool("search_links", {
      title: "Search links",
      description: "Searches the reading list. Every filter is optional. Dates as YYYY-MM-DD.",
      inputSchema: {
        q: z.string().optional().describe("Free text: title, summary, tags, note"),
        category: z.string().optional(),
        subtopic: z.string().optional(),
        status: z.enum(STATUSES).optional(),
        type: z.enum(CONTENT_TYPES).optional(),
        source: z.string().optional().describe("Who saved it: share, chrome, reader, or an assistant's name"),
        project: z.string().optional().describe("Only items that serve this project (score 50+)"),
        verdict: z.enum(VERDICTS).optional(),
        length: z.enum(["quick", "medium", "long"]).optional(),
        from: z.string().optional().describe("Saved on or after this date"),
        to: z.string().optional().describe("Saved on or before this date"),
        limit: z.number().int().min(1).max(100).optional(),
      },
    }, async (f) => {
      const links = store.query(f);
      return json({ total: links.length, links: links.slice(0, f.limit || 20).map(compact) });
    });

    server.registerTool("list_topics", {
      title: "List topics",
      description: "Topics and sub-topics with descriptions and unread counts.",
      inputSchema: {},
    }, async () => json(store.categories()));

    server.registerTool("update_link", {
      title: "Update link",
      description: "Marks an item read or archived, changes its topic, or adds a note. Changing the topic locks the item against the curator agent.",
      inputSchema: {
        id: z.string(),
        status: z.enum(STATUSES).optional(),
        category: z.string().optional(),
        subtopic: z.string().optional(),
        note: z.string().optional(),
      },
    }, async ({ id, ...patch }) => {
      if (!store.get(id)) return { ...json({ error: "not found" }), isError: true };
      if (patch.category || patch.subtopic !== undefined) patch.locked = true;
      return json(compact(await store.update(id, patch)));
    });

    server.registerTool("get_action_plan", {
      title: "Get action plan",
      description: "The deep-dive action plan for an item: key takeaways with evidence, how it applies to each project, next steps, a ready task, a prompt for another AI and caveats. Empty if no deep dive has run yet (use deep_dive).",
      inputSchema: { id: z.string() },
    }, async ({ id }) => {
      const l = store.get(id);
      if (!l) return { ...json({ error: "not found" }), isError: true };
      return json({ id: l.id, title: l.title, url: l.url, stage: l.stage, deep_status: l.deepStatus || "ready", plan: l.deep, actions: l.actions });
    });

    server.registerTool("deep_dive", {
      title: "Deep dive",
      description: "Reads an item in full against the user's projects and writes its action plan. Takes up to a minute and costs a few cents of the user's Claude credit; use it only when asked or when the plan is needed. Returns the plan.",
      inputSchema: { id: z.string() },
    }, async ({ id }) => {
      if (!store.get(id)) return { ...json({ error: "not found" }), isError: true };
      const plan = await pipeline.runDeepDive(id);
      if (!plan || plan.error) return { ...json({ error: plan?.error || "could not run (no API key, or already running)" }), isError: true };
      return json(plan);
    });

    server.registerTool("list_action_requests", {
      title: "List my action requests",
      description: "Items the user handed to you from Voler, with their instruction and action plan. Do what each one asks, then call complete_action_request.",
      inputSchema: { status: z.enum(["pending", "done", "declined"]).optional() },
    }, async ({ status }) => json({ requests: listRequests(store, client, status || "pending") }));

    server.registerTool("complete_action_request", {
      title: "Complete an action request",
      description: "Reports back on a request from list_action_requests: what you did (links, task IDs, findings), or that you declined and why.",
      inputSchema: { link_id: z.string(), action_id: z.string(), result: z.string(), declined: z.boolean().optional() },
    }, async ({ link_id, action_id, result, declined }) => {
      const r = await completeRequest(store, link_id, action_id, client, { result, status: declined ? "declined" : "done" });
      return r.status === 200 ? json({ ok: true }) : { ...json({ error: r.error }), isError: true };
    });

    server.registerTool("create_notion_task", {
      title: "Create a Notion task",
      description: [
        "Files a task in the owner's Notion task database for an item the owner sent you (a pending request).",
        "The owner reads these tasks weeks later to remember what was asked and why, so each one must stand on its own.",
        "Fields you leave out are filled from the item's action plan; Voler adds the background (the item, the triage, your request and its instruction) and the links.",
        "Write why, what and expected in full sentences, tied to the owner's instruction. Returns the task URL; include it in complete_action_request.",
      ].join(" "),
      inputSchema: {
        link_id: z.string(),
        title: z.string().optional().describe("Verb first, specific"),
        why: z.string().optional().describe("Why this is being done: the problem or opportunity, the fact behind it, what it is worth"),
        what: z.string().optional().describe("What will be done, and what is out of scope"),
        steps: z.array(z.string()).optional().describe("Concrete steps in order"),
        expected: z.string().optional().describe("What to expect at the end: deliverable, decision it enables, rough time"),
        changes: z.string().optional().describe("What changes for the project if it works, and if it does not"),
        done_when: z.string().optional().describe("A checkable done-criterion"),
        project: z.string().optional(),
        body: z.string().optional().describe("Deprecated: free text, used as 'what' when 'what' is empty"),
      },
    }, async ({ link_id, ...task }) => {
      if (!notionTask) return { ...json({ error: "not available" }), isError: true };
      const r = await notionTask(link_id, client, task);
      return r.status === 201 ? json({ url: r.url }) : { ...json({ error: r.error, code: r.code }), isError: true };
    });

    server.registerTool("list_projects", {
      title: "List projects",
      description: "The projects every item is judged against, with their descriptions.",
      inputSchema: {},
    }, async () => json(store.projects));

    server.registerTool("get_digest", {
      title: "Weekly digest",
      description: "The latest weekly digest written by the curator agent, in Markdown.",
      inputSchema: {},
    }, async () => {
      const d = store.digests[0];
      return { content: [{ type: "text", text: d ? `Digest of ${d.at.slice(0, 10)}\n\n${d.markdown}` : "No digest yet." }] };
    });

    return server;
  }

  return async function handle(req, res, body, client = "owner") {
    const server = build(client);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };
}
