import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import { once } from "node:events";
import { createProxy, isBlocked } from "../proxy.js";

test("only public IP addresses can leave the proxy, including mapped IPv4", () => {
  for (const ip of [
    "10.0.0.1", "127.0.0.1", "100.64.0.1", "169.254.169.254", "172.17.0.1",
    "192.168.1.1", "0.0.0.0", "224.0.0.1", "240.0.0.1", "198.18.0.1",
    "::1", "fd00::1", "fe80::1", "::ffff:172.17.0.1", "::ffff:100.64.0.1",
    "::ffff:a9fe:1", "::ffff:0:1", "64:ff9b::a00:1", "2002:a00:1::", "::a00:1",
    "fc00::1", "fec0::1", "ff02::1", "255.255.255.255", "100.127.255.254", "::",
    "192.0.2.1", "198.51.100.1", "203.0.113.1", "2001:db8::1", "invalid",
  ]) assert.equal(isBlocked(ip), true, ip);
  for (const ip of ["93.184.216.34", "2606:4700::1", "::ffff:93.184.216.34"]) {
    assert.equal(isBlocked(ip), false, ip);
  }
});

const local = "127.0.0.1";
const publicIP = "93.184.216.34";

async function listen(t, server) {
  server.listen(0, local);
  await once(server, "listening");
  t.after(() => server.close());
  return server.address().port;
}

async function request(port, lines) {
  const client = net.connect(port, local);
  client.setTimeout(3000, () => client.destroy(new Error("proxy timed out")));
  client.write(lines.join("\r\n"));
  let response = "";
  for await (const data of client) response += data;
  return response;
}

test("denied requests never connect or log paths, credentials or bodies", async (t) => {
  const log = t.mock.method(console, "warn", () => {});
  const attempts = [];
  const port = await listen(t, createProxy({
    lookup: async (name) => ({
      "internal.test": [{ address: local }],
      "mixed.test": [{ address: publicIP }, { address: "10.0.0.1" }],
      "public.test": [{ address: publicIP }],
    })[name] ?? [{ address: publicIP }],
    connect: (options) => { attempts.push(options); throw new Error("unexpected connection"); },
  }));
  for (const destination of ["internal.test:443", "127.0.0.1:443", "[::1]:443", "mixed.test:443", "public.test:8000"]) {
    const response = await request(port, [`CONNECT ${destination} HTTP/1.1`, `Host: ${destination}`, "", ""]);
    assert.match(response, /^HTTP\/1.1 403/, destination);
  }
  for (const [target, host] of [
    ["internal.test", "internal.test"], ["public.test", "127.0.0.1"], ["127.1", "127.1"],
    ["public.test:8080", "public.test:8080"],
  ]) {
    const response = await request(port, [
      `GET http://${target}/secret-path HTTP/1.1`, `Host: ${host}`, "Authorization: Bearer secret-token",
      "Content-Length: 11", "Connection: close", "", "secret-body",
    ]);
    assert.match(response, /^HTTP\/1.1 403/, target);
  }
  assert.deepEqual(attempts, []);
  assert.ok(log.mock.callCount() > 0);
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map((call) => call.arguments)), /secret-|authorization/i);
});

test("HTTP and CONNECT use only the checked address and preserve the origin host", async (t) => {
  const upstream = await listen(t, http.createServer((req, res) => {
    res.end([req.headers.host, req.url, req.headers["proxy-authorization"] ?? "clean"].join(" "));
  }));
  const connections = [];
  const queries = [];
  const port = await listen(t, createProxy({
    lookup: async (name, options) => {
      queries.push([name, options.all]);
      return [{ address: publicIP }];
    },
    connect: ({ host, port }) => {
      connections.push([host, port]);
      return net.connect(upstream, local);
    },
  }));
  const response = await request(port, [
    "GET http://public.test/article?a=1 HTTP/1.1", "Host: public.test", "Proxy-Authorization: secret",
    "Connection: close", "", "",
  ]);
  assert.match(response, /^HTTP\/1.1 200/);
  assert.match(response, /public.test \/article\?a=1 clean/);
  // Send the tunnel payload immediately to exercise CONNECT's buffered head.
  const tunnel = await request(port, [
    "CONNECT public.test:443 HTTP/1.1", "Host: public.test:443", "",
    "GET /stream HTTP/1.1", "Host: public.test", "Connection: close", "", "",
  ]);
  assert.match(tunnel, /^HTTP\/1.1 200 .*\r\n\r\nHTTP\/1.1 200/);
  assert.match(tunnel, /public.test \/stream clean/);
  assert.deepEqual(queries, [["public.test", true], ["public.test", true]]);
  assert.deepEqual(connections, [[publicIP, 80], [publicIP, 443]]);
});

test("idle tunnels are closed instead of held open forever", async (t) => {
  const upstream = await listen(t, net.createServer(() => {}));
  const port = await listen(t, createProxy({
    lookup: async () => [{ address: publicIP }],
    connect: () => net.connect(upstream, local),
    idleMs: 150,
  }));
  const client = net.connect(port, local);
  t.after(() => client.destroy());
  client.write("CONNECT public.test:443 HTTP/1.1\r\nHost: public.test:443\r\n\r\n");
  const started = Date.now();
  let response = "";
  client.on("data", (d) => { response += d; });
  const closed = await Promise.race([
    once(client, "close").then(() => true),
    new Promise((r) => setTimeout(() => r(false), 2000)),
  ]);
  assert.match(response, /^HTTP\/1.1 200/);
  assert.equal(closed, true, "tunnel still open after 2 s");
  assert.ok(Date.now() - started >= 100);
});
