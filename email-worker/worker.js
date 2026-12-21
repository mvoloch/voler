// Cloudflare Email Worker: receives mail sent to your Voler address and hands the raw message to
// your Voler server, which turns attachments, links and text into reading-list items.
// Settings (Cloudflare dashboard > Workers > this worker > Settings > Variables, or wrangler):
//   VOLER_URL      https://voler.example.com
//   VOLER_TOKEN    secret: an "email:<key>" entry from CLIENT_TOKENS in Voler's .env
//   ALLOWED_FROM   optional. Empty (recommended): Voler decides, using the list in its More tab, and
//                  mail from unknown senders waits there for your approval. Filled: mail from anyone
//                  else bounces right here and never reaches Voler.
const MAX_BYTES = 25 * 1024 * 1024; // Email Routing's own limit

export default {
  async email(message, env) {
    const allowed = String(env.ALLOWED_FROM || "").toLowerCase().split(/[\s,;]+/).filter(Boolean);
    const from = String(message.headers.get("from") || "").toLowerCase();
    const address = (from.match(/<([^>]+)>/) || [, from])[1].trim();
    if (allowed.length && !allowed.includes(address)) {
      message.setReject("This address only accepts mail from its owner.");
      return;
    }
    if (message.rawSize > MAX_BYTES) {
      message.setReject("Message too large for Voler (25 MB).");
      return;
    }
    const raw = await new Response(message.raw).arrayBuffer();
    const res = await fetch(`${String(env.VOLER_URL || "").replace(/\/$/, "")}/api/email`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.VOLER_TOKEN}`,
        "content-type": "message/rfc822",
        "x-envelope-from": message.from,
      },
      body: raw,
    });
    // 201 saved, 202 held for your approval: both are fine for the sender.
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      // Bounces back to you, so you know it was not saved.
      message.setReject(`Voler did not save this message: ${body.error || res.status}`);
    }
  },
};
