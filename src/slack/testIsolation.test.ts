import "../../scripts/test-env.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ContinuityStore } from "../agent/continuityStore.js";
import { verifyIndexedThreads } from "../agent/startupContinuity.js";
import { parseConfig } from "../config.js";

const root = fs.mkdtempSync(path.join(process.env.WORMHOLE_TEST_ROOT!, "sentinel-"));
const checkout = path.join(root, "checkout");
const dataDir = path.join(root, "isolated-data");
const stateDir = path.join(root, "isolated-state");
fs.mkdirSync(path.join(checkout, "data"), { recursive: true });
const sentinel = path.join(checkout, "data", "active-sessions.json");
const original = '[{"channel":"CREAL","threadTs":"123.456"}]\n';
fs.writeFileSync(sentinel, original);

try {
  // Exercise the actual offending suite in a separate process, with a cwd that
  // contains production-shaped data. Stubbing Slack must not leak marker writes.
  const test = fileURLToPath(new URL("./cyberFollowup.test.ts", import.meta.url));
  const loader = fileURLToPath(import.meta.resolve("tsx"));
  const result = spawnSync(process.execPath, ["--import", loader, test], {
    cwd: checkout,
    env: { ...process.env, WORMHOLE_DATA_DIR: dataDir, WORMHOLE_STATE_DIR: stateDir },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(sentinel, "utf8"), original, "the passing suite must leave the checkout index untouched");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, "active-sessions.json"), "utf8")), [{ channel: "C123", threadTs: "1.1" }]);

  // The startup guard must read the same configured directory as the marker
  // writer, and must still refuse an indexed thread without a binding.
  const store = new ContinuityStore(path.join(root, "fresh", "sessions.sqlite"));
  try {
    await assert.rejects(() => verifyIndexedThreads(checkout, store, dataDir), /Missing verified bindings: C123:1\.1/);
    store.put({ key: "C123:1.1", runtime: "codex", workdir: root, providerHome: root, sessionId: "fake", started: true, state: "ready" });
    await verifyIndexedThreads(checkout, store, dataDir);
  } finally { store.close(); }

  const base = { SLACK_APP_TOKEN: "xapp-test", SLACK_BOT_TOKEN: "xoxb-test", SLACK_SIGNING_SECRET: "test" };
  for (const key of ["WORMHOLE_DATA_DIR", "WORMHOLE_SESSIONS_DIR"]) {
    assert.throws(() => parseConfig({ ...base, [key]: "relative/path" }));
  }
  console.log("✅ test isolation verified — real dispatch writes only sandbox data; checkout index preserved; startup guard still enforced");
} finally { fs.rmSync(root, { recursive: true, force: true }); }
