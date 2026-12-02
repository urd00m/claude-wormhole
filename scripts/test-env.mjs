// Preload before application imports, including for standalone integration tests.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Subprocess fixtures inherit their parent's sandbox and may select a subdirectory
// within it for restart tests. Only the creating process removes the sandbox.
if (!process.env.WORMHOLE_TEST_ROOT) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wormhole-test-"));
  Object.assign(process.env, {
    WORMHOLE_TEST_ROOT: root,
    WORMHOLE_STATE_DIR: path.join(root, "state"),
    WORMHOLE_DATA_DIR: path.join(root, "data"),
    WORMHOLE_SESSIONS_DIR: path.join(root, "sessions"),
    CODEX_HOME: path.join(root, "codex"),
    CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    CLAUDE_CREDENTIALS_FILE: path.join(root, "claude", ".credentials.json"),
    CLAUDE_CREDENTIAL_DIRS: "",
    SLACK_APP_TOKEN: "xapp-stub",
    SLACK_BOT_TOKEN: "xoxb-stub",
    SLACK_SIGNING_SECRET: "stub",
    SLACK_ALLOWED_USER_IDS: "U1,U2,U3,U4",
    SLACK_UNMENTIONED_CHANNEL_IDS: "",
    ANTHROPIC_API_KEY: "stub",
    OPENAI_API_KEY: "stub",
    CODEX_API_KEY: "stub",
  });
  delete process.env.WORMHOLE_WORKER;
  process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
}
