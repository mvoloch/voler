// Notifies other systems (a WhatsApp assistant, n8n, other agents) when something happens.
// Every delivery is signed with HMAC-SHA256 in the X-Voler-Signature header.
import crypto from "node:crypto";

const URLS = (process.env.WEBHOOK_URLS || "").split(",").map((s) => s.trim()).filter(Boolean);
const SECRET = process.env.WEBHOOK_SECRET || "";

export const EVENTS = ["link.saved", "link.classified", "curator.finished", "digest.ready", "brain.read", "brain.decided", "brain.filed"];

export function emit(event, data) {
  if (!URLS.length) return;
  const body = JSON.stringify({ event, at: new Date().toISOString(), data });
  const signature = SECRET ? crypto.createHmac("sha256", SECRET).update(body).digest("hex") : "";
  for (const url of URLS) deliver(url, body, signature, event, 0);
}

function deliver(url, body, signature, event, attempt) {
  fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-voler-event": event,
      ...(signature ? { "x-voler-signature": `sha256=${signature}` } : {}),
    },
    body,
    signal: AbortSignal.timeout(10000),
  })
    .then((res) => {
      if (!res.ok && res.status >= 500) throw new Error(`HTTP ${res.status}`);
    })
    .catch((err) => {
      if (attempt >= 3) return console.error(`webhook ${event} to ${new URL(url).host} failed:`, err.message);
      setTimeout(() => deliver(url, body, signature, event, attempt + 1), 2 ** attempt * 5000);
    });
}
