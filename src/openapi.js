// OpenAPI spec for assistants that use "Actions" (e.g. custom GPTs in ChatGPT).
// It only describes operations and holds no secrets. Auth: Bearer with the assistant's key.
import { BRAIN_CLIENT, TIMEZONE, NUDGE_HOURS, NUDGE_DAILY_LIMIT } from "./config.js";
export function openApiSpec(baseUrl) {
  const reading = {
    suggestion: { type: "string", enum: ["keep", "discard", "nobasis"] },
    basis: { type: "string", enum: ["text", "summary", "title"] },
    reading: { type: "string" }, reason: { type: "string" }, keep: { type: "array", items: { type: "string" } },
    model: { type: "string", description: "A name ending in BRAIN_SOURCE_SUFFIX (default +source) means the primary source was opened." },
    textHash: { type: "string" },
    front: { type: "string", description: "Active front slug. Missing or invalid values become empty. Valid format: ^[a-z0-9][a-z0-9-]{0,59}$" },
  };
  const timestamp = { type: "string", format: "date-time" };
  const nudgeChannel = { type: "string", enum: ["card", "whatsapp"] };
  const linkSchema = {
    type: "object",
    properties: {
      id: { type: "string" }, url: { type: "string" }, title: { type: "string" }, summary: { type: "string" },
      category: { type: "string" }, subtopic: { type: "string" }, contentType: { type: "string" },
      intent: { type: "string" }, timeliness: { type: "string" }, readingMinutes: { type: "integer" },
      tags: { type: "array", items: { type: "string" } }, status: { type: "string" },
      createdAt: { type: "string" }, publishedAt: { type: "string" }, source: { type: "string" },
      needsContent: { type: "boolean" },
      captureAcceptedAt: { ...timestamp, description: "Owner accepted incomplete text. Prevents automatic keep." },
      brain: { type: ["object", "null"], properties: {
        ...reading, readAt: timestamp, decision: { type: "string", enum: ["keep", "discard"] },
        decidedBy: { type: "string", description: "owner, or the name of the brain client" }, decidedAt: timestamp,
        nudgedAt: timestamp, nudgeDay: { type: "string", format: "date", description: `Calendar day in the server time zone (${TIMEZONE})` },
        nudgeChannel, whatsappAt: timestamp,
        filedAt: timestamp, filedPath: { type: "string" },
        autoUndoneAt: { ...timestamp, description: "Owner overrode an automatic decision. Blocks both automatic decisions." },
        unfilePath: { type: "string", description: "Pending removal until the unfiled acknowledgement." },
        unfilePending: { type: "boolean", description: "Pending removal of an automatic note whose path was never reported; the client finds it by item id." },
      } },
      rereadRequestedAt: { type: ["string", "null"], format: "date-time", description: "Last owner reread request. A timestamp newer than the last attempt resets the three tries and six-hour wait once." },
      readerStatus: { type: ["object", "null"], properties: {
        status: { type: "string", enum: ["login", "verification", "no-text", "partial", "error"] },
        at: { type: "string", format: "date-time" },
      } },
      reason: { type: "string", description: "Suggestions only: why it was picked" },
    },
  };
  const q = (name, description, schema = { type: "string" }) => ({ name, in: "query", required: false, description, schema });
  const pathId = (name) => ({ name, in: "path", required: true, schema: { type: "string" } });
  const json = (properties) => ({ "application/json": { schema: { type: "object", properties } } });
  const forbidden = { description: "This credential cannot perform this operation" };
  const queueItems = { type: "array", items: { type: "object", properties: {
    id: { type: "string" }, text: { type: "string" }, textHash: reading.textHash, brain: linkSchema.properties.brain,
  } } };
  const brainResponses = { 200: { description: "Updated" }, 403: forbidden, 404: { description: "Unknown link" } };
  return {
    openapi: "3.1.0",
    info: {
      title: "Voler",
      version: "0.5.0",
      description: [
        "Personal reading inbox that judges every item against your projects. Save links, search, and ask what to read now.",
        "The name owner is reserved and ignored in CLIENT_TOKENS. Internal clients receive HTTP 403 on all other authenticated routes, including MCP.",
        "- reader: GET /api/links with readerQueue=1, POST /api/links, POST /api/links/{id}/reader.",
        `- ${BRAIN_CLIENT} (brain client): GET /api/brain/queue, GET /api/brain/nudges, PUT /api/links/{id}/brain, POST /api/links/{id}/brain/decision, POST /api/links/{id}/brain/filed, POST /api/links/{id}/brain/unfiled, POST /api/links/{id}/brain/nudged.`,
        "- email: POST /api/email.",
      ].join("\n"),
    },
    servers: [{ url: baseUrl }],
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      schemas: { Link: linkSchema },
    },
    security: [{ bearer: [] }],
    paths: {
      "/api/ingest": {
        post: {
          operationId: "saveLinks",
          summary: "Save every link in a text or message to read later",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["text"],
                  properties: {
                    text: { type: "string", description: "Text with one or more URLs" },
                    note: { type: "string", description: "Optional context" },
                    wait: { type: "boolean", description: "Wait up to 25 s for classification so the reply includes the topic and verdict" },
                  },
                },
              },
            },
          },
          responses: { 201: { description: "Saved" } },
        },
      },
      "/api/links": {
        post: {
          operationId: "saveLink",
          summary: "Save one link or supply its page text",
          description: "Send url or text. Only the owner or reader without a device credential can mark unread carousel cards in the same write as the caption.",
          requestBody: { required: true, content: json({
            url: { type: "string" }, text: { type: "string" }, title: { type: "string" }, note: { type: "string" },
            content: { type: "string" }, captureStatus: { type: "string", enum: ["partial"] },
          }) },
          responses: { 200: { description: "Existing link" }, 201: { description: "Created" }, 400: { description: "Missing link or invalid captureStatus" }, 403: forbidden },
        },
        get: {
          operationId: "searchLinks",
          summary: "Search the reading list",
          parameters: [
            q("q", "Free text"),
            q("category", "Topic"),
            q("subtopic", "Sub-topic"),
            q("status", "unread, read or archived"),
            q("brain", "Pending decisions, automatic discards or automatic keeps from the last seven days", { type: "string", enum: ["triage", "autodiscarded", "autokept"] }),
            q("needsContent", "1 for items awaiting text"),
            q("readerQueue", "Required for the reader key. With 1, prepend all pending owner rereads in any status to up to 30 unread items awaiting text. Returns {links}."),
            q("type", "article, news, video, podcast, paper, post, tool, repository, course, book, other"),
            q("length", "quick, medium or long"),
            q("from", "Saved on or after (YYYY-MM-DD)"),
            q("to", "Saved on or before (YYYY-MM-DD)"),
            q("limit", "Maximum items", { type: "integer" }),
          ],
          responses: {
            200: {
              description: "Results",
              content: {
                "application/json": {
                  schema: { type: "object", properties: { total: { type: "integer" }, links: { type: "array", items: { $ref: "#/components/schemas/Link" } } } },
                },
              },
            },
          },
        },
      },
      "/api/suggest": {
        get: {
          operationId: "suggestReading",
          summary: "Suggest what to read now, given the available time",
          parameters: [q("minutes", "Available time in minutes", { type: "integer" }), q("category", "Topic"), q("limit", "How many", { type: "integer" })],
          responses: {
            200: {
              description: "Suggestions with reasons",
              content: { "application/json": { schema: { type: "object", properties: { links: { type: "array", items: { $ref: "#/components/schemas/Link" } } } } } },
            },
          },
        },
      },
      "/api/links/{id}": {
        patch: {
          operationId: "updateLink",
          summary: "Mark read or archived, change topic, or add a note",
          parameters: [pathId("id")],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    acceptCapture: { type: "boolean", const: true, description: "Owner only, no device. Accept a partial capture, or a pending reread when some text is already saved, clearing readerStatus, needsContent and rereadRequestedAt. Sets captureAcceptedAt and blocks automatic keep. Omit needsContent." },
                    needsContent: { type: "boolean", description: "Owner only. True clears readerStatus, sets rereadRequestedAt and blocks automatic discard until capture." },
                    status: { type: "string", enum: ["unread", "read", "archived"] },
                    category: { type: "string" },
                    subtopic: { type: "string" },
                    note: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { 200: { description: "Updated" }, 400: { description: "Invalid or conflicting fields" }, 403: forbidden, 409: { description: "Nothing to accept: not partial and no pending reread with saved text" } },
        },
      },
      "/api/brain/queue": {
        get: {
          operationId: "brainQueue", summary: "Triage work for the owner or brain client, without device credentials",
          parameters: [q("limit", "Per list, default 50, maximum 200", { type: "integer" })],
          responses: { 200: { description: "Process toUnfile before toFile. Recheck each toKeep front against the active list.", content: json({
            toRead: queueItems, toKeep: queueItems, toDiscard: queueItems, toFile: queueItems, toUnfile: queueItems, toNudge: queueItems,
          }) }, 403: forbidden },
        },
      },
      "/api/brain/nudges": {
        get: {
          operationId: "recentNudges", summary: "Recent recommendations, newest first (owner, brain client or BRAIN_READERS, no device)",
          parameters: [q("days", "Rolling days", { type: "integer", minimum: 1, maximum: 30, default: 7 })],
          responses: { 200: { description: "Cards and confirmed WhatsApp promotions", content: json({
            nudges: { type: "array", items: { type: "object", properties: {
              id: { type: "string" }, title: { type: "string" }, url: { type: "string", description: "Empty for non-HTTP(S) items" },
              front: reading.front, reason: reading.reason, keep: reading.keep, nudgedAt: timestamp, nudgeChannel,
              decision: { type: "string" }, decidedBy: { type: "string" }, filedPath: { type: "string" },
            } } },
          }) }, 403: forbidden },
        },
      },
      "/api/links/{id}/brain/nudged": {
        post: {
          operationId: "markNudged", summary: "Record a card or confirm today's WhatsApp delivery (owner or brain client, no device)",
          description: `Cards require a still eligible item, ${NUDGE_HOURS.from}:00 to before ${NUDGE_HOURS.to}:00 (${TIMEZONE}) and at most ${NUDGE_DAILY_LIMIT} per local day.`,
          parameters: [pathId("id")], requestBody: { required: true, content: json({ channel: nudgeChannel }) },
          responses: { ...brainResponses, 200: { description: "Repeated promotion returns unchanged: true", content: json({
            brain: linkSchema.properties.brain, unchanged: { type: "boolean" },
          }) }, 400: { description: "Invalid channel" }, 409: { description: "Ineligible, outside window, daily limit or missing card today" } },
        },
      },
      "/api/links/{id}/brain": {
        put: {
          operationId: "putReading", summary: "Record a reading without replacing decisions (owner or brain client, no device)",
          parameters: [pathId("id")], requestBody: { required: true, content: json(reading) },
          responses: { ...brainResponses, 400: { description: "Invalid suggestion, basis or keep list" } },
        },
      },
      "/api/links/{id}/brain/decision": {
        post: {
          operationId: "brainDecision", summary: "Keep, discard or undo (owner or brain client, no device)",
          description: "Only the owner may undo with an empty decision. Automatic decisions require a matching suggestion, current text, a model ending in BRAIN_SOURCE_SUFFIX, complete capture, transcribed audio and no previous override or decision. Keep also requires a front and no captureAcceptedAt. Discard requires an untouched item.",
          parameters: [pathId("id")], requestBody: { required: true, content: json({ decision: { type: "string", enum: ["keep", "discard", ""] } }) },
          responses: { ...brainResponses, 400: { description: "Invalid decision" }, 409: { description: "Automatic decision blocked, with reason" } },
        },
      },
      "/api/links/{id}/brain/filed": {
        post: {
          operationId: "markFiled", summary: "Report a filed path (owner or brain client, no device)",
          parameters: [pathId("id")], requestBody: { required: true, content: json({ path: { type: "string" } }) }, responses: brainResponses,
        },
      },
      "/api/links/{id}/brain/unfiled": {
        post: {
          operationId: "markUnfiled", summary: "Clear unfilePath and unfilePending after processing removal (owner or brain client, no device)",
          parameters: [pathId("id")], responses: brainResponses,
        },
      },
      "/api/links/{id}/reader": {
        post: {
          operationId: "reportCapture",
          summary: "Report a failed or partial capture (owner or reader only)",
          parameters: [pathId("id")],
          requestBody: { required: true, content: json({
            status: { type: "string", enum: ["login", "verification", "no-text", "partial", "error"] },
            content: { type: "string", description: "Optional short caption for partial. Leaves needsContent unchanged." },
          }) },
          responses: { 200: { description: "Reported" }, 403: forbidden, 404: { description: "Unknown link" } },
        },
      },
      "/api/links/{id}/actions/{action_id}": {
        post: {
          operationId: "completeActionRequest",
          summary: "Complete or decline a request assigned to the caller",
          parameters: [pathId("id"), pathId("action_id")],
          requestBody: { required: true, content: json({
            result: { type: "string" }, status: { type: "string", enum: ["done", "declined"] },
          }) },
          responses: {
            200: { description: "Already closed requests return unchanged=true and the current status without another notification.", content: json({
              status: { type: "integer" }, ok: { type: "boolean" }, unchanged: { type: "boolean" },
              current: { type: "string", enum: ["done", "declined"] },
            }) },
            403: forbidden, 404: { description: "Unknown request" },
          },
        },
      },
      "/api/categories": {
        get: { operationId: "listTopics", summary: "Topics and sub-topics with counts", responses: { 200: { description: "Topics" } } },
      },
      "/api/digests/latest": {
        get: { operationId: "getDigest", summary: "Latest weekly digest in Markdown", responses: { 200: { description: "Digest" } } },
      },
    },
  };
}
