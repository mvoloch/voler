# Connecting AI assistants to Voler

Voler is your reading memory, and your assistants talk to it. Each assistant gets **its own key**. You can revoke one without touching the others, and every link is tagged with who saved it (the `source` field, which the API and MCP can filter by).

## 1. Create the keys

`setup.sh` asks for the names of your assistants and creates a key for each one. To create keys later:

```bash
for a in claude chatgpt whatsapp; do echo "$a:$(openssl rand -hex 24)"; done
```

Join the lines with commas in `CLIENT_TOKENS` in `.env` and restart (`docker compose up -d`). Keep the `reader:<token>` entry that `setup.sh` created if you use the automatic reader. Keys shorter than 16 characters are ignored.

| Action | Assistants | You (owner) |
|---|---|---|
| Save, search, list topics, ask what to read, read the digest | yes | yes |
| Mark as read, change the topic, add a note | yes | yes |
| Delete, export everything, run the agent, undo its changes | no | yes |
| Edit projects, change the password, the Claude API key or the connected extensions | no | yes |

The name `owner` is reserved. Entries with that name in `CLIENT_TOKENS` are ignored after trimming whitespace and ignoring case. The three internal clients have access only to the following authenticated routes. All other protected routes, including both MCP entry points, return HTTP 403 with `{"error":"not allowed"}`.

| Internal client | Allowed routes |
|---|---|
| `reader` | `GET /api/links` with `readerQueue=1`, `POST /api/links`, `POST /api/links/:id/reader` |
| `brain` (the name in `BRAIN_CLIENT`) | `GET /api/brain/queue`, `GET /api/brain/nudges`, `PUT /api/links/:id/brain`, `POST /api/links/:id/brain/decision`, `POST /api/links/:id/brain/filed`, `POST /api/links/:id/brain/unfiled`, `POST /api/links/:id/brain/nudged` |
| `email` | `POST /api/email` |

The owner is whoever signs in with the long key (`APP_TOKEN`) or the password set in the **More** tab.

The browser extension does not use these keys. It signs in with your password, and the server gives it its own credential (`POST /api/device-token`). That credential can only list and save links, and you can revoke it in **More > Connected extensions**.

## 2. Assistants built with Claude: MCP

MCP gives the assistant these tools: `save_link`, `suggest_reading`, `search_links`, `list_topics`, `list_projects`, `update_link` and `get_digest`. It then understands "save this to read later" or "I have 15 minutes, what should I read?".

**Claude API (Messages API)**, with the MCP connector:

```js
const response = await client.beta.messages.create({
  model: "claude-opus-5-6",
  max_tokens: 16000,
  betas: ["mcp-client-2025-11-20"],
  mcp_servers: [{ type: "url", name: "voler", url: "https://YOUR_DOMAIN/mcp", authorization_token: "ASSISTANT_KEY" }],
  tools: [{ type: "mcp_toolset", mcp_server_name: "voler" }],
  messages,
});
```

**Claude Agent SDK**, in `mcpServers`:

```js
mcpServers: {
  voler: { type: "http", url: "https://YOUR_DOMAIN/mcp", headers: { Authorization: "Bearer ASSISTANT_KEY" } },
}
```

**Claude Code:**

```bash
claude mcp add --transport http voler https://YOUR_DOMAIN/mcp --header "Authorization: Bearer ASSISTANT_KEY"
```

**claude.ai (custom connector).** The form has no field for a header, so put the key in the URL: `https://YOUR_DOMAIN/mcp/ASSISTANT_KEY`. Treat that URL like a password.

A suggestion for the assistant's instructions: *"When I send a link and ask for nothing else, save it with save_link. When I ask what to read, use suggest_reading with the time I give you."*

## 3. ChatGPT and the OpenAI API

**Custom GPT.** In Configure, Actions, Create new action:
1. Import from URL: `https://YOUR_DOMAIN/openapi.json`
2. Authentication: API key, type **Bearer**, paste the assistant's key.

The operations show up as `saveLinks`, `searchLinks`, `suggestReading`, `updateLink`, `listTopics` and `getDigest`. The spec uses `PUBLIC_URL` as the server address when it is set in `.env`.

**Responses API**, with a remote MCP tool:

```js
tools: [{
  type: "mcp",
  server_label: "voler",
  server_url: "https://YOUR_DOMAIN/mcp",
  headers: { Authorization: "Bearer ASSISTANT_KEY" },
  require_approval: "never",
}]
```

OpenAI's formats change often. Check their documentation before you set this up.

## 4. WhatsApp bot (or any messaging bot)

For bots that make plain HTTP calls. The replies from `/api/ingest`, `/api/suggest` and `/api/digests/latest` have a `message` field that is already formatted for WhatsApp (4,096 characters at most).

| When | Call |
|---|---|
| A message with a link | `POST /api/ingest` with `{"text": "<the whole message>", "wait": true}` |
| "What can I read in 10 min?" | `GET /api/suggest?minutes=10&limit=3` |
| "Anything about X?" | `GET /api/links?q=X&status=unread&limit=5` |
| Every Monday morning | `GET /api/digests/latest` |

With `wait: true`, the reply waits up to 25 seconds for sorting, so it already says where the link went and whether it is worth reading. Every link in the message is saved, and the rest of the text becomes the note. Duplicates are not saved twice.

To save a screenshot, send `{"image": "<base64>", "mediaType": "image/png"}` to the same `POST /api/ingest`. PNG, JPEG, WebP and GIF up to 5 MB are accepted.

If the bot supports MCP, give it `https://YOUR_DOMAIN/mcp` with its key and it gets all of this without code.

## 5. Email: forward anything to voler@yourdomain

Anything you email to your Voler address lands in your list. Forward an article, a newsletter, or a document someone sent you (on WhatsApp: hold the file, Share, your mail app).
- Each attachment Voler can read (PDF, Word, PowerPoint, Excel, text, images, chat exports) becomes a file item, with the original kept on your server.
- Up to 5 links in the message become link items. The subject becomes their note.
- A newsletter (more links) or a message without links becomes one note with the email's text.
- **Allowed senders only.** You list the addresses that may send in **More > Who can email Voler** (`EMAIL_ALLOWED_FROM` in `.env` adds fixed ones). Mail from anyone else is not read and costs nothing: it waits in that same box, with the sender and subject, until you tap **Approve** (the address joins the list and its waiting mail is processed) or **Discard**. At most 3 messages per unknown sender and 10 in total are held, for 7 days. Mail that failed DMARC is always refused.

Setup with Cloudflare Email Routing (free, needs your domain on Cloudflare):
1. In Voler's `.env`, add a key for the email worker, then restart Voler. Add your own addresses in **More > Who can email Voler** (or as `EMAIL_ALLOWED_FROM` in `.env`):
   ```
   CLIENT_TOKENS=...,email:<a new random key, e.g. openssl rand -hex 24>
   ```
2. In the Cloudflare dashboard, open your domain, **Email**, **Email Routing**, and turn it on (Cloudflare adds the DNS records).
3. Deploy the worker in `email-worker/`: set `VOLER_URL` in `wrangler.toml` (leave `ALLOWED_FROM` empty so unknown senders wait for your approval in Voler, or fill it to bounce everyone else at Cloudflare), then run `npx wrangler deploy` and `npx wrangler secret put VOLER_TOKEN` (paste the `email:` key from step 1).
4. In **Email Routing**, **Routing rules**, create a custom address (for example `voler@yourdomain`) with the action **Send to a Worker**, `voler-email`.
5. Optional: set `EMAIL_ADDRESS=voler@yourdomain` in `.env` so the More tab shows the address to forward to.
6. Send yourself a test: a message with a link to `voler@yourdomain`. It shows up in Now within a minute.

Limits: Cloudflare accepts messages up to 25 MB including attachments, and attachments grow about a third inside an email, so files of about 18 MB fit. For bigger files use Send to on Windows or the share menu (50 MB). Any other inbound-mail service works too: it only has to POST the raw message (`Content-Type: message/rfc822`) to `/api/email` with `Authorization: Bearer <email key>`.

## 6. Action plans and agent requests

Triage says whether something is worth reading. The **action plan** says what to do with it: Claude reads the whole piece (the full page, or the original file) against your projects and writes the key takeaways with evidence, where it applies in each project with a first step, up to 3 next steps, a ready task, a prompt to hand to another AI, a short message to share, and caveats.
- On demand: **Make an action plan** in the item's detail.
- Automatically: items judged "worth reading" with high priority get one right after triage, up to `DEEP_DIVE_DAILY_LIMIT` per day (default 10). Turn it off with `DEEP_DIVE_AUTO=off`.
- Model: `DEEP_DIVE_MODEL` (default `claude-sonnet-5-6`) at `DEEP_DIVE_EFFORT` (default `medium`). Roughly a few US cents per plan, depending on length.

From a plan, one tap: share (the phone's share sheet), ask Claude or ChatGPT (opens with the prompt filled in, and copies it), copy the task, or **send to an agent**. Each item also has a stage: has a plan, in progress, applied (with a one-line outcome) or dropped. Now shows a "Ready to act" list.

**Tasks in Notion.** In **More > Tasks in Notion**, paste an internal integration token (create one at notion.so/profile/integrations) and the link to your task database, after adding the integration to it (database menu **•••** > **Connections**). Each action plan then gets a **Create task in Notion** button: the page has the task title and steps, the source link, and the first project the plan applies to. Voler fills a property named like *Project*/*Projeto* (select, multi-select or text) and one like *Source*/*Link* (URL) when they exist. The token stays in `secrets.json`.

**Agents receive only what you send them.** Every named key in `CLIENT_TOKENS` except `reader`, `email`, the brain client and the reserved name `owner` shows up as a "Send to <name>" button. When you tap it and write an instruction, Voler:
1. records the request on the item (status *waiting*),
2. sends the `action.requested` webhook if you set `WEBHOOK_URLS`,
3. lists it for that agent only: MCP tool `list_action_requests`, or `GET /api/actions` with the agent's key.

The agent does the work and reports back with MCP `complete_action_request` (or `POST /api/links/:id/actions/:action_id` with `{"result": "...", "status": "done" | "declined"}`). The result shows on the item. An agent cannot see or close another agent's requests. Repeating a completion returns HTTP 200 with `ok: true`, `unchanged: true` and `current` (`done` or `declined`). The first result stays in place and no second notification is sent.

MCP tools for agents: `get_action_plan`, `deep_dive` (runs a plan; costs your Claude credit), `list_action_requests`, `complete_action_request`, and `create_notion_task` (also `POST /api/links/:id/notion`). An agent can file a Notion task only for an item you sent it while the request is pending, using the Notion connection you set up in Voler; it needs no Notion access of its own.

## 7. REST API

Send `Authorization: Bearer KEY` with every call.

| Method and path | What it does |
|---|---|
| `POST /api/links` `{url or text, note?, title?, content?, captureStatus?}` | Save one link. `content` is page text you already have. Only the owner or reader without a device credential can send `captureStatus: "partial"` (403 otherwise, 400 for other values). Saves the caption and flag together, even when the existing text is kept |
| `POST /api/links/:id/reader` `{status, content?}` | Owner or reader only. Report login, verification, no-text, error or partial. A short partial caption leaves `needsContent` unchanged. The older two-call sequence still works |
| `POST /api/ingest` `{text, note?, wait?}` | Save every link in a message |
| `POST /api/files` | Save files: multipart with one or more `file` fields (and `note?`), or the raw file as the body with `?name=report.pdf`. Up to `MAX_FILE_MB` (50 MB). PDF, Word, PowerPoint, Excel, text, Markdown, CSV, HTML, images and WhatsApp chat exports (.txt or .zip). The original is kept on the server and an extract of the text goes into the list. The same file sent twice is the same item |
| `GET /files/:id` | Download the original file (owner only) |
| `POST /api/links/:id/deep` | Make the action plan in the background (`deepStatus` is `running` until it is saved) |
| `POST /api/links/:id/actions` `{type, agent?, instruction?}` | Record an action; `type: "agent"` hands the item to an agent (owner only) |
| `GET /api/actions?status=pending` | Requests handed to the calling agent (the owner sees all) |
| `POST /api/links/:id/actions/:action_id` `{result, status?}` | An agent reports back on its request |
| `GET /api/brain/queue?limit=` | Owner or brain client, no device, as for the five writes below. Returns `toRead` (new or changed text without a decision), `toKeep`, `toDiscard` (automatic candidates), `toFile` (kept but unfiled), `toUnfile` (pending removals) and `toNudge` (eligible recommendations). Each item includes `brain`, `text` (up to 15,000 characters) and `textHash` (first 16 hex characters of SHA-256). Read and decision candidates rank by best project score, then newest. Limit per list defaults to 50, maximum 200 |
| `PUT /api/links/:id/brain` `{suggestion, reading, keep[], reason, model, basis, textHash, front}` | Writes a reading and preserves decision and filing fields. Suggestions are `keep`, `discard`, `nobasis`. Bases are `text`, `summary`, `title`. Optional `front` must match `^[a-z0-9][a-z0-9-]{0,59}$` or becomes empty. The client verifies active membership |
| `POST /api/links/:id/brain/decision` `{decision}` | Keep (`keep`), archive (`discard`) or undo (`""`, owner only, otherwise 403). Records `decidedBy` as `owner` or the brain client's name. Blocked automatic decisions return 409 with a reason |
| `POST /api/links/:id/brain/filed` `{path}` | Report the filed path |
| `POST /api/links/:id/brain/nudged` `{channel}` | Owner or brain client only. Record a `card` or confirm `whatsapp`. Returns `{brain}` on success, 400 for an invalid channel, 409 with `{error}` for a blocked request |
| `GET /api/brain/nudges?days=7` | Owner, brain client or a name in `BRAIN_READERS` only, no device. Returns `{nudges: [...]}` in reverse recommendation order over the last N days (default 7, maximum 30). Each entry has `id, title, url, front, reason, keep, nudgedAt, nudgeChannel, decision, decidedBy, filedPath`. Non-HTTP(S) URLs become empty strings |
| `POST /api/links/:id/brain/unfiled` `{}` | Acknowledge removal processing and clear `brain.unfilePath` and `brain.unfilePending` |
| `POST /api/links/:id/text` | Fetch the page again and store only its text, for items saved before the text was kept. Does not sort or judge again (owner only) |
| `POST /api/email` | A raw email (`message/rfc822`) from an inbound-mail service. See section 5 |
| `GET /api/suggest?minutes=&category=&limit=` | What to read now, with the reason |
| `GET /api/links?q=&category=&subtopic=&status=&type=&length=&intent=&timeliness=&verdict=&project=&source=&from=&to=&sort=&limit=` | Search, with counts per filter. Includes `rereadRequestedAt` when set. The reader key requires `readerQueue=1` and returns `{links}` with all pending rereads first, then up to 30 ordinary unread items awaiting text |
| `GET /api/links/:id` | One link, with its text |
| `PATCH /api/links/:id` | Status, note, title, tags or topic. Setting the topic locks the link. The following capture controls require the owner without a device credential. `needsContent: true` clears `readerStatus` and sets `rereadRequestedAt` (ISO 8601) to restart the three tries without the six-hour wait. `needsContent: false` cancels the text request and clears `rereadRequestedAt`. Send `acceptCapture: true` alone to clear the capture status and set `needsContent` to false in one write. This records `captureAcceptedAt` and prevents automatic keep. It also accepts a reread that is still waiting while some text is already saved (for example, the reread hit a login). 409 otherwise. Any write that ends the wait clears `rereadRequestedAt` |
| `POST /api/links/:id/reclassify` | Sort it again |
| `POST /api/links/:id/analyze` | Judge it against your projects again |
| `GET /api/categories` | Topics, sub-topics and descriptions |
| `GET /api/projects` | Your projects |
| `GET /api/digests/latest` | Latest weekly digest |
| `GET /api/curator` | Agent status and history |
| `POST /api/curator/run` `{digest?: true}` | Run the agent now (owner only) |
| `POST /api/journal/:id/undo` | Undo one change by the agent (owner only) |
| `DELETE /api/links/:id` | Delete a link, and its file if it has one (owner only) |
| `GET /export.json`, `GET /export.md` | Export (owner only) |

Accepted values:
- `status`: `unread`, `read`, `archived`
- `verdict`: `read` (worth reading), `maybe`, `skip`
- `priority` (in the analysis): `high`, `medium`, `low`
- `type`: `article`, `news`, `video`, `podcast`, `paper`, `post`, `tool`, `repository`, `course`, `book`, `other`
- `intent`: `read`, `study`, `try`, `reference`, `share`
- `timeliness`: `evergreen`, `dated`
- `length`: `quick` (up to 5 min), `medium` (5 to 15 min), `long` (over 15 min)

### Brain triage

Optional, and off until you set it up. If you keep a notes folder or knowledge base, a program of yours can read what you save, suggest what to keep or discard, and file the good items there. Voler holds the queue, the rules and your decisions. The client that reads and files is yours to write; it is not included.

To turn it on, add a key named `brain` to `CLIENT_TOKENS`. If you set another name in `BRAIN_CLIENT`, add its key too: without it the server refuses to start. Settings, all in `.env`:

| Setting | Default | What it does |
|---|---|---|
| `BRAIN_CLIENT` | `brain` | Name of that client in `CLIENT_TOKENS` |
| `BRAIN_READERS` | none | Other clients that may read recent recommendations |
| `BRAIN_SOURCE_SUFFIX` | `+source` | Ending the client adds to `model` when it opened the primary source |
| `TIMEZONE` | the server's, UTC in Docker | Time zone for recommendations, e.g. `Europe/Lisbon` |
| `NUDGE_HOURS` | `9-20` | Hours when recommendations are allowed |
| `NUDGE_DAILY_LIMIT` | `3` | Recommendations per day |

A *front* is one of your active subjects, written as a short slug such as `kitchen-renovation`. The client decides which fronts are active.

Both automatic decisions require an undecided item, a matching suggestion based on current text, a model ending in `BRAIN_SOURCE_SUFFIX` (primary source opened and verified by the client), no pending content, no untranscribed audio marker and no login, verification, no-text, error or partial capture status. Discard also requires no plan, actions, note, stage, lock or manual classification. Keep instead requires a nonempty front and no `captureAcceptedAt`. The client rechecks the active front immediately before requesting keep. Earlier readings without a front remain manual.

List pending readings with `brain=triage`, automatic discards with `brain=autodiscarded` and automatic keeps from the last seven days with `brain=autokept` on `GET /api/links`. Automatic notes are marked unreviewed. An owner reversal sets `brain.autoUndoneAt`, preventing further automatic decisions even after rereading. Reversing an automatic keep moves its filed path to `unfilePath`, including a path reported after undo. When no path was ever reported, `unfilePending` asks the client to find the marked note by item id. Any owner undo, even of the owner's own keep, sets `autoUndoneAt`. Process removals before filing, even if the owner has chosen keep again. Delete only marked automatic notes in the folder your client manages, preserve manual notes and acknowledge removals after a successful commit.

Recommendations use the automatic keep checks, allowing an existing automatic keep. Filed automatic keeps come first, then project score. An owner decision, undo, discard or previous recommendation blocks a new card. The server rechecks eligibility at write time. It records `nudgedAt`, `nudgeDay` and `nudgeChannel` only during `NUDGE_HOURS`. `NUDGE_DAILY_LIMIT` cards per local day exhaust the quota (`409`, error `daily limit reached`). Undo preserves the recommendation and its quota use.

Record the card before sending. Only after confirmed delivery, promote today's card with `whatsapp`. This records `whatsappAt` without spending a second slot. Repeating the promotion that day returns 200 with `unchanged: true`. The server sends no messages.

## 8. Webhooks: Voler tells other systems

Set `WEBHOOK_URLS` (comma-separated) and `WEBHOOK_SECRET`. Events:

| Event | Suggested use |
|---|---|
| `digest.ready` | Send the weekly digest as a message |
| `link.classified` | Confirm where a link went (optional, can get noisy) |
| `link.saved`, `curator.finished` | Integrations and logs |
| `link.analyzed` | An action plan is ready |
| `action.requested` | You handed an item to an agent: the payload has the instruction, the item and its action plan |
| `action.completed` | An agent reported back on a request |
| `brain.read` | The Brain wrote its reading of an item |
| `brain.decided` | An owner or automatic decision changed |
| `brain.filed` | The Brain filed a kept item |

Each event is a `POST` with the body `{ "event": "...", "at": "...", "data": {...} }` and the event name in the `X-Voler-Event` header. When `WEBHOOK_SECRET` is set, the `X-Voler-Signature` header holds `sha256=` plus the HMAC-SHA256 of the raw body. Check it before you trust the call:

```js
import crypto from "node:crypto";
const expected = Buffer.from("sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET).update(rawBody).digest("hex"));
const given = Buffer.from(req.headers["x-voler-signature"] || "");
const ok = given.length === expected.length && crypto.timingSafeEqual(given, expected);
```

If a delivery fails with a server error or a network error, Voler tries again up to 3 more times, waiting longer each time.

## 9. Quick test for each key

```bash
curl -H "Authorization: Bearer KEY" https://YOUR_DOMAIN/api/categories   # 200 = ok, 401 = wrong key
```
