import { lookup as resolve } from "node:dns/promises";
import http from "node:http";
import { pathToFileURL } from "node:url";
import net from "node:net";

const blocked = new net.BlockList();
for (const cidr of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
]) {
  const [ip, bits] = cidr.split("/");
  blocked.addSubnet(ip, Number(bits));
}

// Only global unicast or mapped IPv4. BlockList applies IPv4 rules to mapped addresses too.
const allowedV6 = new net.BlockList();
allowedV6.addSubnet("2000::", 3, "ipv6");
allowedV6.addSubnet("::ffff:0:0", 96, "ipv6");
blocked.addSubnet("2001::", 23, "ipv6"); // special protocols including Teredo
blocked.addSubnet("2001:db8::", 32, "ipv6");
blocked.addSubnet("2002::", 16, "ipv6"); // 6to4
blocked.addSubnet("3fff::", 20, "ipv6");

export function isBlocked(ip) {
  if (net.isIPv4(ip)) return blocked.check(ip);
  return !net.isIPv6(ip) || ip.includes("%") || !allowedV6.check(ip, "ipv6") || blocked.check(ip, "ipv6");
}

function target(req) {
  const tunnel = req.method === "CONNECT";
  if (tunnel && !/^(?:\[[\da-f:]+\]|[^:/?#@\\]+):(80|443)$/i.test(req.url)) return;
  if (!tunnel && !/^http:\/\//i.test(req.url)) return;
  const url = URL.parse(tunnel ? "http://" + req.url : req.url);
  if (!url || url.username || url.password || !["80", "443"].includes(url.port || "80")) return;
  // Never forward a second authority supplied via Host.
  if (!tunnel && ![url.host, url.hostname + ":" + (url.port || "80")].includes(req.headers.host?.toLowerCase())) return;
  return url;
}

export function createProxy({ lookup = resolve, connect = net.connect, idleMs = 120000 } = {}) {
  async function handle(req, res, head) {
    const tunnel = req.method === "CONNECT";
    function fail(status) {
      if (status === 403) console.warn("egress denied request");
      if (tunnel) res.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
      else res.writeHead(status, { connection: "close" }).end();
    }

    if (tunnel) res.on("error", () => res.destroy());
    const url = target(req);
    if (!url) return fail(403);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    try {
      const addresses = net.isIP(hostname) ? [{ address: hostname }] : await lookup(hostname, { all: true, order: "ipv4first" });
      if (!addresses.length || addresses.some(({ address }) => isBlocked(address))) return fail(403);
      if (res.destroyed) return;
      const destination = { host: addresses[0].address, port: Number(url.port || 80) };
      if (tunnel) {
        const socket = connect(destination);
        res.on("close", () => socket.destroy());
        // An idle tunnel (no bytes either way) is closed, so a page cannot hold connections open forever.
        socket.setTimeout(idleMs, () => { socket.destroy(); res.destroy(); });
        res.setTimeout(idleMs, () => { socket.destroy(); res.destroy(); });
        let established = false;
        socket.once("error", () => established ? res.destroy() : fail(502));
        socket.once("connect", () => {
          established = true;
          res.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) socket.write(head);
          socket.pipe(res).pipe(socket);
        });
        return;
      }

      const headers = { ...req.headers };
      for (const name of ["proxy-authorization", "proxy-connection", "connection", "upgrade",
        "keep-alive", "te", "trailer", "transfer-encoding", ...(headers.connection || "").split(",")]) {
        delete headers[name.trim().toLowerCase()];
      }
      headers.host = url.host;
      const upstream = http.request({
        ...destination, method: req.method, path: url.pathname + url.search, headers,
        createConnection: () => connect(destination),
      }, (response) => {
        res.writeHead(response.statusCode, response.headers);
        response.on("error", () => res.destroy());
        response.pipe(res);
      });
      upstream.on("error", () => res.headersSent ? res.destroy() : fail(502));
      upstream.setTimeout(idleMs, () => upstream.destroy(new Error("idle")));
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    } catch {
      fail(502);
    }
  }

  const server = http.createServer(handle);
  server.on("connect", handle);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createProxy().listen(3128, "0.0.0.0");
}
