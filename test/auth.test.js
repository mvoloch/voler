import { test } from "node:test";
import assert from "node:assert/strict";
import { hashPassword, verifyPassword, LoginLimiter, clientIp } from "../src/auth.js";

test("password is stored as a hash and verified", () => {
  const h = hashPassword("cavalo azul dorme");
  assert.equal(h.algo, "scrypt");
  assert.ok(!JSON.stringify(h).includes("cavalo"));
  assert.equal(verifyPassword("cavalo azul dorme", h), true);
  assert.equal(verifyPassword("cavalo azul dorm", h), false);
  assert.notEqual(hashPassword("x".repeat(9)).salt, hashPassword("x".repeat(9)).salt);
});

test("locks the IP after 5 failures and unlocks after 15 minutes", () => {
  let now = 0;
  const l = new LoginLimiter({ now: () => now });
  for (let i = 0; i < 5; i++) l.fail("1.1.1.1");
  assert.equal(l.blocked("1.1.1.1"), "ip");
  assert.equal(l.blocked("2.2.2.2"), "");
  now += 15 * 60000 + 1;
  assert.equal(l.blocked("1.1.1.1"), "");
});

test("global limit against attempts from many IPs", () => {
  const l = new LoginLimiter({ now: () => 0 });
  for (let i = 0; i < 30; i++) l.fail(`10.0.0.${i}`);
  assert.equal(l.blocked("9.9.9.9"), "global");
});

test("a success clears the IP failures", () => {
  const l = new LoginLimiter({ now: () => 0 });
  for (let i = 0; i < 4; i++) l.fail("1.1.1.1");
  l.success("1.1.1.1");
  l.fail("1.1.1.1");
  assert.equal(l.blocked("1.1.1.1"), "");
});

test("real IP: trusts the Cloudflare header only from the local tunnel", () => {
  assert.equal(clientIp({ socket: { remoteAddress: "127.0.0.1" }, headers: { "cf-connecting-ip": "200.1.2.3" } }), "200.1.2.3");
  assert.equal(clientIp({ socket: { remoteAddress: "::ffff:172.18.0.1" }, headers: { "cf-connecting-ip": "200.1.2.3" } }), "200.1.2.3");
  assert.equal(clientIp({ socket: { remoteAddress: "8.8.8.8" }, headers: { "cf-connecting-ip": "1.2.3.4" } }), "8.8.8.8");
});
