// Sign-in password and protection against repeated attempts.
// The password is stored only as a salted scrypt hash in secrets.json. The long key (APP_TOKEN)
// always keeps working, for integrations and so you are never locked out if you forget the password.
import crypto from "node:crypto";

const KEYLEN = 64;
const COST = { N: 16384, r: 8, p: 1 };
export const MIN_PASSWORD = 8;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password).normalize("NFC"), salt, KEYLEN, COST);
  return { algo: "scrypt", salt: salt.toString("hex"), hash: hash.toString("hex"), ...COST };
}

export function verifyPassword(password, stored) {
  if (!stored || stored.algo !== "scrypt") return false;
  const salt = Buffer.from(stored.salt, "hex");
  const expected = Buffer.from(stored.hash, "hex");
  const got = crypto.scryptSync(String(password).normalize("NFC"), salt, expected.length, { N: stored.N, r: stored.r, p: stored.p });
  return crypto.timingSafeEqual(got, expected);
}

// Per-IP limit (5 failures = 15 minutes locked) and a global limit, against attempts from many IPs.
export class LoginLimiter {
  constructor({ perIp = 5, global = 30, windowMs = 15 * 60000, now = () => Date.now() } = {}) {
    Object.assign(this, { perIp, global, windowMs, now });
    this.fails = new Map(); // ip -> [failure timestamps]
    this.all = [];
  }

  #recent(list) {
    const cutoff = this.now() - this.windowMs;
    return list.filter((t) => t > cutoff);
  }

  blocked(ip) {
    this.all = this.#recent(this.all);
    const mine = this.#recent(this.fails.get(ip) || []);
    this.fails.set(ip, mine);
    if (mine.length >= this.perIp) return "ip";
    if (this.all.length >= this.global) return "global";
    return "";
  }

  fail(ip) {
    const t = this.now();
    this.fails.set(ip, [...this.#recent(this.fails.get(ip) || []), t]);
    this.all.push(t);
    if (this.fails.size > 10000) this.fails.clear(); // keeps memory bounded
  }

  success(ip) {
    this.fails.delete(ip);
  }
}

// The visitor's real IP. Behind a Cloudflare Tunnel the connection comes from 127.0.0.1 and the IP is in
// the CF-Connecting-IP header; we trust it only when the connection is local (the tunnel), never from outside.
export function clientIp(req) {
  const remote = req.socket?.remoteAddress || "";
  const local = /^(127\.|::1$|::ffff:127\.)/.test(remote) || /^(172\.(1[6-9]|2\d|3[01])\.|10\.|192\.168\.)/.test(remote.replace(/^::ffff:/, ""));
  const forwarded = req.headers["cf-connecting-ip"] || String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return local && forwarded ? forwarded : remote;
}
