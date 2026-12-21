import { test } from "node:test";
import assert from "node:assert/strict";
import { browserOptions, transcriberHeaders } from "../reader.js";

test("the managed browser proxies external pages only when configured", () => {
  const options = browserOptions({ EGRESS_PROXY: "http://egress:3128", APP_LANG: "pt-BR" });
  // The browser never needs the internal services: a third-party link to http://voler:8080 must hit the proxy.
  assert.deepEqual(options.proxy, { server: "http://egress:3128" });
  assert.equal(options.locale, "pt-BR");
  assert.equal(browserOptions({}).proxy, undefined);
  assert.equal(browserOptions({}, false).headless, false);
});

test("transcription never borrows the reader credential", () => {
  assert.deepEqual(transcriberHeaders({ TRANSCRIBER_TOKEN: "t", READER_TOKEN: "reader" }), {
    authorization: "Bearer t", "content-type": "application/json",
  });
  assert.notEqual(transcriberHeaders({ READER_TOKEN: "reader" }).authorization, "Bearer reader");
});
