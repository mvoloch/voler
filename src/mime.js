// Minimal email (MIME) parser, no dependencies. Enough for mail forwarded to Voler: headers,
// plain-text and HTML bodies, attachments, base64 and quoted-printable, common charsets,
// and RFC 2047 encoded words in subjects and file names.

const MAX_PARTS = 200;

function decodeCharset(buf, charset = "utf-8") {
  const cs = String(charset || "utf-8").toLowerCase().replace(/^"|"$/g, "");
  try {
    return new TextDecoder(cs === "us-ascii" ? "utf-8" : cs).decode(buf);
  } catch {
    return new TextDecoder("utf-8").decode(buf);
  }
}

function decodeQP(str) {
  const bytes = [];
  const s = str.replace(/=\r?\n/g, "");
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      // Keep the original bytes of non-ASCII characters (the raw message was read as latin1).
      bytes.push(s.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

// "=?utf-8?B?...?=" and "=?iso-8859-1?Q?...?=" inside headers.
export function decodeWords(value = "") {
  return String(value)
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, cs, enc, text) => {
      const buf = enc.toUpperCase() === "B" ? Buffer.from(text, "base64") : decodeQP(text.replace(/_/g, " "));
      return decodeCharset(buf, cs);
    });
}

function parseHeaders(block) {
  const headers = {};
  const lines = block.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
  for (const line of lines) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    const value = line.slice(i + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${value}` : value;
  }
  return headers;
}

// "text/plain; charset=utf-8; name=x" -> { value: "text/plain", params: { charset, name } }
function parseParams(header = "") {
  const [value, ...rest] = String(header).split(";");
  const params = {};
  for (const p of rest) {
    const i = p.indexOf("=");
    if (i < 0) continue;
    let k = p.slice(0, i).trim().toLowerCase();
    let v = p.slice(i + 1).trim().replace(/^"|"$/g, "");
    // RFC 2231: filename*=utf-8''Relat%C3%B3rio.pdf
    if (k.endsWith("*")) {
      k = k.slice(0, -1);
      const m = v.match(/^([^']*)'[^']*'(.*)$/);
      if (m) {
        const bytes = Buffer.from(m[2].replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), "latin1");
        v = decodeCharset(bytes, m[1] || "utf-8");
      }
    }
    params[k] = decodeWords(v);
  }
  return { value: value.trim().toLowerCase(), params };
}

function splitMessage(raw) {
  const m = raw.match(/\r?\n\r?\n/);
  if (!m) return { head: raw, body: "" };
  return { head: raw.slice(0, m.index), body: raw.slice(m.index + m[0].length) };
}

function decodeBody(body, encoding) {
  const enc = String(encoding || "").toLowerCase();
  if (enc === "base64") return Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
  if (enc === "quoted-printable") return decodeQP(body);
  return Buffer.from(body, "latin1");
}

// Walks the MIME tree. The raw message is handled as a latin1 string so every byte survives.
function walk(raw, out, depth = 0) {
  if (depth > 10 || out.count++ > MAX_PARTS) return;
  const { head, body } = splitMessage(raw);
  const headers = parseHeaders(head);
  const type = parseParams(headers["content-type"] || "text/plain");
  const disposition = parseParams(headers["content-disposition"] || "");
  if (type.value.startsWith("multipart/") && type.params.boundary) {
    const b = `--${type.params.boundary}`;
    const parts = body.split(b).slice(1);
    for (const part of parts) {
      if (part.startsWith("--")) break;
      walk(part.replace(/^\r?\n/, ""), out, depth + 1);
    }
    return;
  }
  if (type.value === "message/rfc822") return walk(body, out, depth + 1);
  const data = decodeBody(body, headers["content-transfer-encoding"]);
  const name = disposition.params.filename || type.params.name || "";
  const isAttachment = disposition.value === "attachment" || (name && !type.value.startsWith("text/"));
  if (isAttachment || (!type.value.startsWith("text/") && name)) {
    out.attachments.push({ name, type: type.value, buffer: data });
  } else if (type.value === "text/plain" && !out.text) {
    out.text = decodeCharset(data, type.params.charset);
  } else if (type.value === "text/html" && !out.html) {
    out.html = decodeCharset(data, type.params.charset);
  } else if (name) {
    out.attachments.push({ name, type: type.value, buffer: data });
  }
}

// "Ana <ana@example.com>" -> "ana@example.com"
export function addressOf(value = "") {
  const m = String(value).match(/<([^>]+)>/) || String(value).match(/([^\s,;]+@[^\s,;]+)/);
  return m ? m[1].trim().toLowerCase() : "";
}

export function htmlToText(html = "") {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => `${text.replace(/<[^>]+>/g, "")} ${href} `)
    .replace(/<br\s*\/?>|<\/(p|div|h\d|li|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

export function parseEmail(input) {
  const raw = Buffer.isBuffer(input) ? input.toString("latin1") : String(input);
  const { head } = splitMessage(raw);
  const headers = parseHeaders(head);
  const out = { text: "", html: "", attachments: [], count: 0 };
  walk(raw, out);
  return {
    from: addressOf(decodeWords(headers.from)),
    fromRaw: decodeWords(headers.from || ""),
    subject: decodeWords(headers.subject || "").trim(),
    authResults: headers["authentication-results"] || "",
    text: (out.text || htmlToText(out.html)).replace(/\r\n/g, "\n").trim(),
    attachments: out.attachments,
  };
}
