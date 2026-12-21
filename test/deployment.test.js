import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Parse without expanding credentials or loading an environment file.
const python = ["python3", "python"].find((cmd) => {
  try { execFileSync(cmd, ["-c", "import yaml"], { stdio: "ignore" }); return true; } catch { return false; }
});
assert.ok(python, "These tests need Python with PyYAML: pip install pyyaml");
const load = (f) => JSON.parse(execFileSync(python, [
  "-c", "import json, sys, yaml; print(json.dumps(yaml.safe_load(sys.stdin)))",
], { input: readFileSync(new URL(`../${f}`, import.meta.url), "utf8").replace(/!(reset|override)/g, "") }));

test("the library, reader and transcriber keep their data in volumes", () => {
  const compose = load("docker-compose.yml");
  const { voler, reader, transcriber } = compose.services;
  assert.equal(compose.name, "voler");
  assert.equal(voler.environment.APP_LANG, undefined);
  assert.equal(voler.environment.UI_LANG, "${UI_LANG:-en}");
  assert.equal(reader.environment.APP_LANG, "${APP_LANG:-en}");
  for (const [name, service] of Object.entries(compose.services)) {
    if (name !== "voler") assert.equal(service.environment?.UI_LANG, undefined, name);
  }
  assert.deepEqual(voler.volumes, ["voler-data:/data"]);
  assert.ok(Object.hasOwn(compose.volumes, "voler-data"));
  assert.notEqual(compose.volumes["voler-data"]?.external, true, "a new installation must not need a volume made by hand");
  assert.equal(reader.environment.VOLER_URL, "http://voler:8080");
  assert.equal(reader.environment.PER_SITE_PER_DAY, "${READER_PER_SITE_PER_DAY:-0}");
  assert.deepEqual(reader.depends_on, ["voler", "transcriber", "egress"]);
  assert.deepEqual(reader.volumes, ["reader-profile:/profile", "reader-state:/state"]);
  assert.deepEqual(transcriber.volumes, ["whisper-models:/models"]);
  assert.equal(reader.environment.TRANSCRIBER_URL, "http://transcriber:8090");
});

test("only the server and egress bridge the isolated reader network", () => {
  const { services: { voler, reader, transcriber, egress }, networks } = load("docker-compose.yml");
  assert.equal(networks?.internal_net?.internal, true);
  for (const service of [reader, transcriber]) {
    assert.deepEqual(service.networks, ["internal_net"]);
    assert.equal(service.ports, undefined);
    assert.equal(service.network_mode, undefined);
  }
  assert.deepEqual(voler.networks, ["default", "internal_net"]);
  assert.deepEqual(voler.ports, ["${BIND_ADDR:-127.0.0.1}:${HOST_PORT:-8080}:8080"]);
  assert.deepEqual(egress.profiles, ["reader"]);
  assert.deepEqual(egress.networks, ["internal_net", "outbound"]);
  assert.ok(Object.hasOwn(networks, "outbound"));
  assert.notEqual(networks.outbound?.internal, true);
  assert.equal(egress.ports, undefined);
  assert.ok(transcriber.depends_on.includes("egress"));
  assert.ok(egress.mem_limit, "egress needs a memory cap");
  // The server reads .env; it never needs the transcriber key.
  assert.equal(voler.environment.TRANSCRIBER_TOKEN, "");
});

test("no container has a fixed name, so two copies can run side by side", () => {
  const base = load("docker-compose.yml");
  for (const [name, svc] of Object.entries(base.services)) assert.equal(svc.container_name, undefined, name);
  assert.deepEqual(base.services.voler.ports, ["${BIND_ADDR:-127.0.0.1}:${HOST_PORT:-8080}:8080"]);
});

test("reader falls back to the real service name", () => {
  const src = readFileSync(new URL("../reader/reader.js", import.meta.url), "utf8");
  assert.match(src, /\|\| "http:\/\/voler:8080"\)/);
});

test("only the browser gets a reader proxy and all transcriber downloads use egress", () => {
  const { reader, transcriber } = load("docker-compose.yml").services;
  const proxy = "http://egress:3128";
  assert.equal(reader.environment.EGRESS_PROXY, proxy);
  assert.equal(transcriber.environment.PROXY_URL, proxy);
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
    assert.equal(transcriber.environment[key], proxy, key);
    assert.equal(reader.environment[key], undefined, key);
  }
  assert.equal(transcriber.environment.NO_PROXY, "voler,transcriber,localhost");
  assert.equal(reader.environment.NO_PROXY, undefined);
});

test("the transcriber has its own required key in the installation", () => {
  const { reader, transcriber } = load("docker-compose.yml").services;
  assert.equal(transcriber.environment.TRANSCRIBER_TOKEN, "${TRANSCRIBER_TOKEN:?run ./setup.sh first}");
  assert.equal(transcriber.environment.READER_TOKEN, undefined);
  assert.equal(reader.environment.TRANSCRIBER_TOKEN, transcriber.environment.TRANSCRIBER_TOKEN);
});

test("setup.sh creates every key Compose requires", () => {
  const setup = readFileSync(new URL("../setup.sh", import.meta.url), "utf8");
  const compose = readFileSync(new URL("../docker-compose.yml", import.meta.url), "utf8");
  const required = new Set([...compose.matchAll(/\$\{(\w+):\?/g)].map((m) => m[1]));
  assert.ok(required.size);
  for (const key of required) assert.match(setup, new RegExp(`^${key}=\\$\\{${key}\\}$`, "m"), key);
});
