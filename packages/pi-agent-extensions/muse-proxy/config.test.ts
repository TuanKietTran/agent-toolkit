import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadConfig } from "./config.ts";

const WORK_DIR = "/tmp/claude-1000/s/019005951150/scratchpad/work/muse-pool-pi";

function tempConfig(t: TestContext, value: unknown): string {
  mkdirSync(WORK_DIR, { recursive: true });
  const dir = mkdtempSync(join(WORK_DIR, "config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "muse-proxy.json");
  writeFileSync(file, JSON.stringify(value));
  return file;
}

test("old format keeps working, endpoint defaults to default", (t) => {
  const file = tempConfig(t, { baseUrl: "http://g0:8766/v1/", apiKey: "key-old" });
  const config = loadConfig({}, file);
  assert.equal(config.baseUrl, "http://g0:8766/v1");
  assert.equal(config.apiKey, "key-old");
  assert.equal(config.endpoint, "default");
});

test("named pick uses that entry's baseUrl and apiKey", (t) => {
  const file = tempConfig(t, {
    baseUrl: "http://top:8766/v1",
    apiKey: "key-top",
    endpoints: [
      { name: "g1", baseUrl: "http://g1:8766/v1", apiKey: "key-g1" },
      { name: "g2", baseUrl: "http://g2:8766/v1", apiKey: "key-g2" },
    ],
  });
  const config = loadConfig({ PI_MUSE_PROXY_ENDPOINT: "g2" }, file);
  assert.equal(config.baseUrl, "http://g2:8766/v1");
  assert.equal(config.apiKey, "key-g2");
  assert.equal(config.endpoint, "g2");
});

test("unknown endpoint throws naming the known names, never the keys", (t) => {
  const file = tempConfig(t, {
    baseUrl: "http://top:8766/v1",
    apiKey: "key-top",
    endpoints: [
      { name: "g1", baseUrl: "http://g1:8766/v1", apiKey: "key-g1" },
      { name: "g2", baseUrl: "http://g2:8766/v1", apiKey: "key-g2" },
    ],
  });
  assert.throws(
    () => loadConfig({ PI_MUSE_PROXY_ENDPOINT: "g9" }, file),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /unknown endpoint "g9"/);
      assert.match(err.message, /g1, g2/);
      assert.doesNotMatch(err.message, /key-g1|key-g2|key-top/);
      return true;
    },
  );
});

test("env URL and key override the named entry", (t) => {
  const file = tempConfig(t, {
    baseUrl: "http://top:8766/v1",
    apiKey: "key-top",
    endpoints: [{ name: "g1", baseUrl: "http://g1:8766/v1", apiKey: "key-g1" }],
  });
  const config = loadConfig(
    { PI_MUSE_PROXY_ENDPOINT: "g1", PI_MUSE_PROXY_URL: "http://env:8766/v1", PI_MUSE_PROXY_KEY: "key-env" },
    file,
  );
  assert.equal(config.baseUrl, "http://env:8766/v1");
  assert.equal(config.apiKey, "key-env");
  assert.equal(config.endpoint, "g1");
});

test("env URL alone overrides only the URL, key still comes from the entry", (t) => {
  const file = tempConfig(t, {
    baseUrl: "http://top:8766/v1",
    apiKey: "key-top",
    endpoints: [{ name: "g1", baseUrl: "http://g1:8766/v1", apiKey: "key-g1" }],
  });
  const config = loadConfig({ PI_MUSE_PROXY_ENDPOINT: "g1", PI_MUSE_PROXY_URL: "http://env:8766/v1" }, file);
  assert.equal(config.baseUrl, "http://env:8766/v1");
  assert.equal(config.apiKey, "key-g1");
  assert.equal(config.endpoint, "g1");
});

test("named entry falls back to top-level values for fields it omits", (t) => {
  const file = tempConfig(t, {
    baseUrl: "http://top:8766/v1",
    apiKey: "key-top",
    endpoints: [{ name: "g1", baseUrl: "http://g1:8766/v1" }],
  });
  const config = loadConfig({ PI_MUSE_PROXY_ENDPOINT: "g1" }, file);
  assert.equal(config.baseUrl, "http://g1:8766/v1");
  assert.equal(config.apiKey, "key-top");
  assert.equal(config.endpoint, "g1");
});
