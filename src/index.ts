import { drainRestricted } from "./restricted/handler.js";
import { RESTRICTED_USERS, RESTRICTED_CHANNEL } from "./restricted/policy.js";
import { app } from "./slack/app.js";
import { env } from "./config.js";
import { registerHandlers, setSchedulerForHandlers } from "./slack/handlers.js";
import { registerInteractions } from "./slack/interactions.js";
import { detectAuth, describeAuth } from "./auth.js";
import { getCronStore } from "./scheduler/store.js";
import { Scheduler } from "./scheduler/scheduler.js";
import { makeRunner } from "./scheduler/runner.js";
import { clearAllOnBoot, markActive } from "./slack/activeMarker.js";
import { ensureCommandsLinked } from "./skillsLink.js";
import { ensureCavemanReady } from "./cavemanLink.js";
import { getCavemanStore } from "./agent/cavemanStore.js";
import { initCredentialPool } from "./credentialPool.js";
import { getContinuityStore } from "./agent/continuityStore.js";
import { verifyIndexedThreads } from "./agent/startupContinuity.js";
import { ROOT_DIR, DATA_DIR } from "./config.js";
import { sessions } from "./agent/manager.js";
import { getResidentWorkerRegistry } from "./agent/residentWorkerRegistry.js";
import { drainBackgroundWorkers } from "./agent/tools/spawn.js";

async function main() {
  const continuity = getContinuityStore();
  await verifyIndexedThreads(ROOT_DIR, continuity, DATA_DIR);
  continuity.acquireOwner();
  console.log(
    env.SLACK_ALLOWED_USER_IDS.length
      ? `🔒 Unrestricted Slack requests allowed for: ${env.SLACK_ALLOWED_USER_IDS.join(", ")}`
      : "🔒 No unrestricted Slack users allowed; set SLACK_ALLOWED_USER_IDS to enable unrestricted requests.",
  );
  console.log(`🔒 Docker-only users: ${RESTRICTED_USERS.join(", ")}; channel: ${RESTRICTED_CHANNEL}. Containers must pass profile verification before execution.`);
  const auth = detectAuth();
  console.log(`💬 Unrestricted channel replies require @mentions except in: ${env.SLACK_UNMENTIONED_CHANNEL_IDS.join(", ") || "none"}. DMs do not require mentions.`);
  if (auth.kind === "none") {
    console.error(
      "❌ No Claude auth configured.\n" +
        "   Either set ANTHROPIC_API_KEY in .env, or authenticate your Claude\n" +
        "   subscription account by running:  npm run login",
    );
    process.exit(1);
  }
  console.log(`🔐 Claude auth: ${describeAuth(auth)}`);

  // Multi-account credential pool — balances across Claude subscriptions.
  const pool = initCredentialPool(env.CLAUDE_CREDENTIAL_DIRS);
  if (pool) {
    const st = pool.status();
    console.log(`🔄 Credential pool: ${st.available}/${st.total} account(s) available`);
  }

  // Make the vendored arch-common command library available in every session
  // (symlink into ~/.claude/commands). Best-effort: a failure here never
  // blocks startup.
  try {
    const link = ensureCommandsLinked();
    const icon = link.status === "linked" || link.status === "ok" ? "📚" : "⚠️";
    console.log(`${icon} arch-common commands: ${link.message}`);
  } catch (err) {
    console.warn(
      `[boot] ensureCommandsLinked failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Caveman compression — generate the wormhole-owned Claude settings
  // file and cache the Codex preamble text. Best-effort: failure here
  // just means the `caveman <level>` Slack control phrase will be a no-op
  // until the vendored files reappear.
  try {
    const art = ensureCavemanReady();
    if (art) {
      const level = getCavemanStore().get();
      console.log(`🪨 caveman: ready (level: ${level}). Toggle from Slack with "caveman on" / "caveman off".`);
    } else {
      console.warn("⚠️  caveman: vendored files missing under arch-common/caveman/ — toggle will no-op.");
    }
  } catch (err) {
    console.warn(
      `[boot] ensureCavemanReady failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Build the scheduler. Use a lazy getter for the cron MCP tool so a job
  // firing right at boot still sees the right Scheduler instance.
  let scheduler: Scheduler | null = null;
  const runner = makeRunner(app.client, () => {
    if (!scheduler) throw new Error("scheduler not initialized");
    return scheduler;
  });
  scheduler = new Scheduler(getCronStore(), runner);
  setSchedulerForHandlers(scheduler);

  try {
    await clearAllOnBoot(app.client);
    for (const binding of continuity.list()) {
      const location = binding.key.match(/^([CDG][A-Z0-9]+):(\d+\.\d+)$/);
      if (binding.state !== "closed" && location) await markActive(app.client, location[1], location[2]);
    }
  } catch (err) {
    console.warn(
      `[boot] clearAllOnBoot failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const handlers = registerHandlers(app);
  registerInteractions(app);

  scheduler.start();
  const cronCount = scheduler.list().length;
  if (cronCount > 0) {
    console.log(`⏰ Scheduler active: ${cronCount} cron${cronCount === 1 ? "" : "s"} loaded`);
  }

  let shutdownStarted = false;
  const shutdown = async () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    sessions.startDrain();
    console.log("\nDraining accepted turns and workers; new messages remain in the durable inbox…");
    scheduler?.stopAll();
    try {
      await handlers.waitForIdle();
      await drainRestricted();
      await drainBackgroundWorkers();
      await getResidentWorkerRegistry().drain();
      await sessions.drain();
      await app.stop();
      pool?.cleanup();
      continuity.close();
      process.exit(0);
    } catch (error) {
      console.error("Deployment drain did not complete; the process remains running. Do not force a restart.", error);
    }
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await app.start();
  void handlers.replayPending(app.client).catch((error) => console.error("Pending messages remain preserved; replay stopped:", error));
  console.log(`⚡️ Bolt app running (model=${env.ANTHROPIC_MODEL})`);
}

main().catch((err) => {
  console.error("Fatal error during startup:", err);
  process.exit(1);
});
