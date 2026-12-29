import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  createSdkMcpServer,
  query,
  tool,
  type CanUseTool,
  type McpSdkServerConfigWithInstance,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { env } from "../../config.js";
import { SYSTEM_PROMPT } from "../systemPrompt.js";
import { MAX_SUBAGENT_DEPTH } from "../subagentDepth.js";
import type { TaskEvent } from "../session.js";
import { CodexRuntime } from "../runtime/codex.js";
import type { CodexProcessFactory } from "../runtime/codexProcess.js";
import type { EffortLevel } from "../runtime/types.js";
import type { QueryFn } from "../runtime/claude.js";
import { getResidentWorkerRegistry, type ResidentWorkerRegistry } from "../residentWorkerRegistry.js";
import { getCavemanStore } from "../cavemanStore.js";
import { ensureCavemanReady } from "../../cavemanLink.js";

/** Result shape shared by the resident-worker tool handlers. */
export type SpawnToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

/**
 * Per-call launch overrides for a spawned worker. Runtime-neutral, same
 * spirit as the alias layer's AgentLaunchConfig (runtime/types.ts):
 * Claude applies model/effort as SDK options; Codex maps them to
 * `-m <model>` / `-c model_reasoning_effort=<level>`. An effort level a
 * runtime doesn't support is that runtime's problem, not ours.
 */
export type WorkerLaunch = { model?: string; effort?: EffortLevel };

/**
 * Context for one level of the spawn-MCP hierarchy. `depth` is THIS MCP's
 * level (the parent thread is depth 0; the main thread's spawn MCP is
 * built at depth 0; when its tool fires, it spawns a worker at depth 1
 * whose own spawn MCP is built at depth 1, etc.).
 *
 * The `build*` factories are closures: each spawned worker gets its OWN
 * Slack MCP / canUseTool instance, so worker state (posted messages,
 * consent prompts) is scoped correctly.
 */
export type SpawnCtx = {
  workdir: string;
  depth: number;
  /** Build a Slack-post MCP scoped to the parent thread (workers post back into the original thread). */
  buildSlackMcp: () => McpSdkServerConfigWithInstance;
  /** Build a canUseTool gate (destructive-bash consent, etc.) for one worker. */
  buildCanUseTool: () => CanUseTool;
  /** Lifecycle hook — fired when a worker starts and when it completes. */
  onTaskEvent?: (event: TaskEvent) => void;
  /**
   * Owner thread key for resident workers (namespaces the registry so two
   * Slack threads can each have a "researcher" without collision). Omitted
   * for nested/recursive spawn levels that don't manage resident workers.
   */
  threadKey?: string;
  /**
   * Test seam — overrides the codex subprocess factory used for Codex
   * workers. Production omits this and CodexRuntime uses the real
   * spawnCodexProcess. Lets the test suite exercise the Codex worker path
   * without invoking the real `codex` CLI.
   */
  codexProcessFactory?: CodexProcessFactory;
  /**
   * Test seam — overrides the resident-worker registry. Production omits
   * this and the global singleton is used (so resident workers persist
   * across messages). Tests inject a registry wired with a fake worker
   * factory to exercise the resident tool handlers without real Claude.
   */
  residentRegistry?: ResidentWorkerRegistry;
  /**
   * Test seam — overrides the SDK `query` used for one-shot Claude
   * workers. Production omits this (real `query` opens a CLI subprocess,
   * not viable in unit tests). Same pattern as ClaudeRuntime.queryFn.
   */
  claudeQueryFn?: QueryFn;
};

/**
 * Module-level tracker of in-flight background workers. Keeps a strong
 * reference to the worker promise so it doesn't get GC'd before the SDK
 * pipeline finishes, and lets a future introspection tool (or shutdown
 * handler) see what's running. Entries self-delete on completion.
 */
const inflightBackgroundWorkers = new Map<string, Promise<void>>();

/** Snapshot — exposed for tests / introspection. */
export function activeBackgroundWorkerCount(): number {
  return inflightBackgroundWorkers.size;
}

/** Let recursive/background work finish before the bot releases ownership. */
export async function drainBackgroundWorkers(): Promise<void> {
  while (inflightBackgroundWorkers.size > 0) await Promise.allSettled([...inflightBackgroundWorkers.values()]);
}

/**
 * Build the `spawn` MCP server for a given level. Exposes one tool —
 * `spawn` — with synchronous (default) and background (fire-and-forget)
 * modes.
 *
 * Synchronous: handler awaits the worker's entire query() and returns
 * its final text as the tool result.
 *
 * Background (background: true OR run_in_background: true): handler
 * returns IMMEDIATELY with a dispatch ack; the worker runs in an async
 * IIFE; completion is surfaced via onTaskEvent (NOT the tool result).
 *
 * Workers receive:
 *   - Slack MCP (post status / files back to the thread).
 *   - A nested spawn MCP at depth + 1 (so workers can recurse, bounded
 *     by MAX_SUBAGENT_DEPTH).
 *   - The parent's canUseTool gate (destructive-bash consent still applies).
 *
 * Workers do NOT receive workdir/cron mutator MCPs.
 */
export type WorkerOutcome = { finalText: string; outcome: "completed" | "failed" };

/**
 * Claude worker dispatch — wraps the existing `query()` loop. Extracted
 * to module scope so the tool handler can branch on the requested runtime
 * without ballooning into a single 200-line closure. Returns the worker's
 * canonical final text + outcome.
 */
export async function runClaudeWorker(
  ctx: SpawnCtx,
  prompt: string,
  workerMcpServers: Record<string, McpSdkServerConfigWithInstance>,
  launch: WorkerLaunch = {},
): Promise<WorkerOutcome> {
  // Accumulate all main-agent assistant text blocks; the terminal `result`
  // text is only the final message, so it serves as a fallback rather than
  // overwriting earlier segments — otherwise a long, tool-interleaved worker
  // report is truncated to its tail (see runtime/claude.ts for the bug).
  let finalText = "";
  let resultText: string | null = null;
  let outcome: "completed" | "failed" = "completed";
  // Caveman propagation — same per-call lookup pattern as ClaudeRuntime,
  // so a recursive worker spawned mid-flight picks up the current
  // global level on its next-spawn.
  const cavemanLevel = getCavemanStore().get();
  const cavemanArt = cavemanLevel === "off" ? null : ensureCavemanReady();
  const cavemanWorkerExtraArgs =
    cavemanArt && cavemanLevel !== "off" ? { settings: cavemanArt.settingsPath } : undefined;
  const cavemanWorkerEnv =
    cavemanArt && cavemanLevel !== "off" ? { CAVEMAN_DEFAULT_MODE: cavemanLevel } : {};
  try {
    const queryFn: QueryFn = ctx.claudeQueryFn ?? (query as unknown as QueryFn);
    const workerQ = queryFn({
      prompt,
      options: {
        cwd: ctx.workdir,
        model: launch.model ?? env.ANTHROPIC_MODEL,
        // Per-call reasoning effort (SDK option) — mirrors runtime/claude.ts.
        ...(launch.effort ? { effort: launch.effort } : {}),
        systemPrompt: { type: "preset", preset: "claude_code", append: SYSTEM_PROMPT },
        tools: { type: "preset", preset: "claude_code" },
        disallowedTools: ["AskUserQuestion"],
        canUseTool: ctx.buildCanUseTool(),
        mcpServers: workerMcpServers,
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        additionalDirectories: ["/"],
        includePartialMessages: false,
        ...(cavemanWorkerExtraArgs ? { extraArgs: cavemanWorkerExtraArgs } : {}),
        env: { ...buildWorkerEnv(), ...cavemanWorkerEnv },
      },
    });

    for await (const msg of workerQ as AsyncIterable<SDKMessage>) {
      if (msg.type === "result") {
        const r = msg as { subtype?: string; result?: string };
        if (r.subtype === "success" && typeof r.result === "string") {
          resultText = r.result;
        }
      } else if (msg.type === "assistant") {
        const m = msg as {
          parent_tool_use_id?: string | null;
          message?: { content?: unknown };
        };
        if (m.parent_tool_use_id) continue;
        const content = (m.message?.content ?? []) as Array<{ type?: string; text?: string }>;
        for (const block of content) {
          if (block.type === "text" && typeof block.text === "string") {
            finalText += block.text;
          }
        }
      }
    }
    // Prefer the accumulated assistant text; fall back to the result text
    // only when the worker surfaced no assistant text blocks.
    if (finalText.length === 0 && resultText != null) finalText = resultText;
  } catch (err) {
    outcome = "failed";
    finalText = err instanceof Error ? err.message : String(err);
  }
  return { finalText, outcome };
}

/**
 * Codex worker dispatch — instantiates a fresh `CodexRuntime` for the
 * worker, sends the prompt as a single turn, returns its final text. The
 * worker:
 *   - Sees NO wormhole MCP tools (Codex's MCP integration is a separate,
 *     deferred slice — see TODO "Codex parity — MCP shim"). So this is
 *     "ask Codex a question, get its answer back" rather than a fully-
 *     featured agent. Useful for second opinions, model-specific tasks.
 *   - Cannot recursively spawn — same reason.
 *   - Runs in the parent's workdir (`ctx.workdir`).
 *   - Honors the harness's coarse Codex sandbox (--sandbox workspace-write
 *     + --dangerously-bypass-approvals-and-sandbox) configured inside
 *     CodexRuntime; the wormhole's consent classifier doesn't gate
 *     Codex's native shell. See README + USAGE.
 *
 * The `ctx.codexProcessFactory` test seam lets unit tests inject a fake
 * CodexProcess yielding synthesized JSONL — production omits this and
 * CodexRuntime uses spawnCodexProcess.
 */
export async function runCodexWorker(
  ctx: SpawnCtx,
  prompt: string,
  launch: WorkerLaunch = {},
): Promise<WorkerOutcome> {
  try {
    const rt = new CodexRuntime({
      threadKey: `spawn-${randomUUID()}`,
      workdir: ctx.workdir,
      // Per-call model/effort overrides — CodexRuntime maps these to
      // `-m <model>` / `-c model_reasoning_effort=<level>`.
      launch,
      // Give the codex worker the spawn MCP so it can launch further agents
      // instead of being one-shot. It runs at this spawn level's depth;
      // its children spawn at depth+1, bounded by the cap in the server.
      enableSpawnMcp: true,
      spawnDepth: ctx.depth + 1,
      processFactory: ctx.codexProcessFactory,
    });
    const out = await rt.send({ text: prompt });
    return { finalText: out.finalText, outcome: "completed" };
  } catch (err) {
    return {
      finalText: err instanceof Error ? err.message : String(err),
      outcome: "failed",
    };
  }
}

export function buildSpawnMcp(ctx: SpawnCtx): McpSdkServerConfigWithInstance {
  const myDepth = ctx.depth;

  const spawnTool = tool(
    "spawn",
    `Spawn a worker sub-agent for parallel or context-isolated work. This is the ONLY sub-agent dispatch path in this harness — native Agent/Task tool calls are denied at the canUseTool gate and redirected here. The worker has the full Claude Code tool surface AND this spawn tool itself, so deep orchestration patterns (Planner / Plan-critic / Executor / Verifier / Verdict-critic) work to depth ${MAX_SUBAGENT_DEPTH}. For parallel work, set background: true (or run_in_background: true) on EVERY independent spawn and dispatch the whole batch before waiting. Default blocking calls can run serially through the Claude MCP tool path even when emitted in one assistant message; multiple tool_use blocks alone do not guarantee parallel execution. Background calls return immediately with a dispatch ack, and worker completion is posted to the Slack thread later via a task-notification event. Collect completion notifications and worker outputs before combining results; a dispatch ack is not completion. Use blocking mode when the next step needs this worker's result. Set runtime: "codex" to dispatch the worker to the OpenAI Codex CLI instead of Claude — useful for second opinions or Codex-specific behavior; Codex workers see no MCP tools and cannot recursively spawn. Per-call \`model\` and \`effort\` (low|medium|high|xhigh|max) tune the worker's model and reasoning effort. Current spawn-MCP depth: ${myDepth}.`,
    {
      prompt: z
        .string()
        .describe("Self-contained worker prompt. The worker has no channel back to you for follow-ups — commit any context it needs into this prompt."),
      description: z
        .string()
        .optional()
        .describe("Short human-readable label for this worker, shown in Slack lifecycle events."),
      background: z
        .boolean()
        .optional()
        .describe("Set true for every independent worker in a parallel batch: return immediately, then collect completion notifications. Default false blocks until this worker finishes and can serialize a batch, even in one assistant message."),
      run_in_background: z
        .boolean()
        .optional()
        .describe("Alias for `background` — accepted for compatibility with Claude Code CLI style. If either flag is true, the call runs in background mode."),
      runtime: z
        .enum(["claude", "codex"])
        .optional()
        .describe("Which runtime to launch the worker under. 'claude' (default) gets the full Claude Code tool surface and can recursively spawn. 'codex' dispatches to the codex CLI subprocess and returns its final text — Codex workers see no MCP tools and can't spawn further workers, so reach for it when you want a second opinion or Codex-specific capability, not when you need recursive orchestration."),
      model: z
        .string()
        .optional()
        .describe("Model override for this worker (e.g. a claude-* id for Claude workers, gpt-* for Codex workers). Default: the harness's configured model. For resident workers, applied at creation only — later spawns to the same name ignore it."),
      effort: z
        .enum(["low", "medium", "high", "xhigh", "max"])
        .optional()
        .describe("Reasoning effort for this worker. Claude honors all five levels (SDK `effort` option); Codex maps it to `-c model_reasoning_effort` (low/medium/high are the portable subset). Not inherited by the worker's own child spawns. For resident workers, applied at creation only."),
      name: z
        .string()
        .optional()
        .describe("Name a RESIDENT worker. The first spawn with a given name launches a long-lived Claude process that stays warm; subsequent spawns with the SAME name send the new prompt to that SAME live process, which retains full in-memory context from earlier turns (no re-spawn, no resume). Use this for an assistant you want to keep coming back to. Kill it with worker_kill; it also dies on bot restart. Requires resident: true."),
      resident: z
        .boolean()
        .optional()
        .describe("Set true (with `name`) to make the worker resident — a process kept alive across invocations, holding its own conversation context in memory. Default false = the normal one-shot worker (runs once, exits). Resident workers are Claude-only for now and ignore the background/runtime flags."),
    },
    async ({ prompt, description, background, run_in_background, runtime, model, effort, name, resident }) => {
      const launch: WorkerLaunch = { model, effort };
      // --- Resident worker path -------------------------------------------
      // A named, long-lived process that retains in-memory context across
      // invocations. Routed entirely through the registry; the one-shot
      // background/runtime machinery below does not apply.
      if (resident === true) {
        return handleResidentSpawn(ctx, { prompt, name, ...launch }, ctx.residentRegistry ?? getResidentWorkerRegistry());
      }

      const workerRuntime: "claude" | "codex" = runtime ?? "claude";
      const workerDepth = myDepth + 1;
      // Depth cap applies only to the Claude path — Codex workers don't
      // see the spawn MCP at all, so recursion isn't possible regardless
      // of depth. Bypassing the cap for Codex keeps the door open for
      // future "Claude → Codex → Claude" orchestration patterns once the
      // Codex MCP shim ships.
      if (workerRuntime === "claude" && workerDepth > MAX_SUBAGENT_DEPTH) {
        return {
          content: [
            {
              type: "text",
              text: `spawn denied: worker would run at depth ${workerDepth}, cap is ${MAX_SUBAGENT_DEPTH}`,
            },
          ],
          isError: true,
        };
      }

      const isBackground = background === true || run_in_background === true;
      const taskId = `spawn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const label = description ?? prompt.slice(0, 80).replace(/\s+/g, " ");

      ctx.onTaskEvent?.({
        kind: "started",
        taskId,
        description: label,
        subagentType:
          workerRuntime === "codex"
            ? `wormhole-spawn-codex${isBackground ? "-bg" : ""}`
            : isBackground
            ? `wormhole-spawn-bg-d${workerDepth}`
            : `wormhole-spawn-d${workerDepth}`,
      });

      // Build the worker's MCP map (Claude only). Codex workers see no
      // MCP, so this is skipped for that runtime.
      const buildClaudeWorkerMcp = (): Record<string, McpSdkServerConfigWithInstance> => {
        const workerSpawnMcp = buildSpawnMcp({ ...ctx, depth: workerDepth });
        return {
          slack: ctx.buildSlackMcp(),
          spawn: workerSpawnMcp,
        };
      };

      const runWorker = async (): Promise<WorkerOutcome> =>
        workerRuntime === "codex"
          ? runCodexWorker(ctx, prompt, launch)
          : runClaudeWorker(ctx, prompt, buildClaudeWorkerMcp(), launch);

      if (!isBackground) {
        // Synchronous path: block on the worker.
        const { finalText, outcome } = await runWorker();
        ctx.onTaskEvent?.({
          kind: "notification",
          taskId,
          status: outcome,
          summary: finalText.slice(0, 400),
        });
        return {
          content: [{ type: "text", text: finalText || "(worker produced no text)" }],
          isError: outcome === "failed",
        };
      }

      // Background path: kick off the worker, return immediately.
      const bgPromise = (async () => {
        try {
          const { finalText, outcome } = await runWorker();
          ctx.onTaskEvent?.({
            kind: "notification",
            taskId,
            status: outcome,
            summary: finalText.slice(0, 400),
          });
        } catch (err) {
          // Defense in depth — runWorker should catch everything, but a
          // bug there must not crash the bot via UnhandledPromiseRejection.
          const m = err instanceof Error ? err.message : String(err);
          ctx.onTaskEvent?.({
            kind: "notification",
            taskId,
            status: "failed",
            summary: `internal: ${m}`,
          });
        } finally {
          inflightBackgroundWorkers.delete(taskId);
        }
      })();
      inflightBackgroundWorkers.set(taskId, bgPromise);

      return {
        content: [
          {
            type: "text",
            text: `worker ${taskId} dispatched (background). Completion will be posted as a task notification in this Slack thread when the worker finishes.`,
          },
        ],
      };
    },
  );

  // --- Resident-worker management tools --------------------------------
  // Only meaningful at the top spawn level (where ctx.threadKey is set).
  // Nested spawn MCPs don't own resident workers, so we omit these tools
  // for them to keep the sub-agent surface clean.
  const residentRegistry = ctx.residentRegistry ?? getResidentWorkerRegistry();
  const managementTools = ctx.threadKey
    ? [buildWorkerListTool(residentRegistry, ctx.threadKey), buildWorkerKillTool(residentRegistry, ctx.threadKey)]
    : [];

  return createSdkMcpServer({
    name: "spawn",
    version: "0.1.0",
    tools: [spawnTool, ...managementTools],
    alwaysLoad: true,
  });
}

/**
 * Resident-spawn handler. Creates the named worker on first use (capturing
 * this thread's Slack MCP + consent gate so it can post back and stays
 * gated), or routes the prompt to the already-warm worker. Returns the
 * worker's reply synchronously — the worker stays alive afterward.
 *
 * Exported + registry-injected so the resident tool path can be unit-tested
 * with a fake registry (no real Claude process).
 */
export async function handleResidentSpawn(
  ctx: SpawnCtx,
  args: { prompt: string; name?: string } & WorkerLaunch,
  registry: ResidentWorkerRegistry,
): Promise<SpawnToolResult> {
  if (!args.name || args.name.trim().length === 0) {
    return {
      content: [
        {
          type: "text",
          text: "resident spawn requires a non-empty `name` so the worker can be addressed and killed later.",
        },
      ],
      isError: true,
    };
  }
  if (!ctx.threadKey) {
    return {
      content: [
        {
          type: "text",
          text: "resident workers can only be created at the top spawn level (no threadKey in this context).",
        },
      ],
      isError: true,
    };
  }

  // model/effort take effect only when this call CREATES the worker — the
  // streaming query() is opened once with fixed options, so a later spawn
  // to the same warm worker can't change them (matches the caveman caveat).
  const worker = registry.getOrCreate({
    name: args.name,
    ownerThread: ctx.threadKey,
    workdir: ctx.workdir,
    model: args.model,
    effort: args.effort,
    canUseTool: ctx.buildCanUseTool(),
    mcpServers: { slack: ctx.buildSlackMcp() },
  });

  try {
    const reply = await worker.send(args.prompt);
    return { content: [{ type: "text", text: reply }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text", text: `resident worker '${args.name}' failed: ${msg}` }],
      isError: true,
    };
  }
}

/** Pure formatter for worker_list output. Exported for tests. */
export function formatWorkerList(registry: ResidentWorkerRegistry, threadKey: string): SpawnToolResult {
  const infos = registry.list(threadKey);
  if (infos.length === 0) {
    return { content: [{ type: "text", text: "No resident workers in this thread." }] };
  }
  const lines = infos.map((w) => {
    const bits = [`• \`${w.name}\` — ${w.status}`, `  created: ${w.createdAt}`];
    if (w.lastRunAt) bits.push(`  last run: ${w.lastRunAt}`);
    if (w.lastError) bits.push(`  last error: ${w.lastError}`);
    return bits.join("\n");
  });
  return { content: [{ type: "text", text: lines.join("\n") }] };
}

/** Pure handler for worker_kill. Exported for tests. */
export function killResidentWorker(
  registry: ResidentWorkerRegistry,
  threadKey: string,
  name: string,
): SpawnToolResult {
  const killed = registry.kill(threadKey, name);
  return {
    content: [
      {
        type: "text",
        text: killed
          ? `Killed resident worker \`${name}\`.`
          : `No live resident worker named \`${name}\` in this thread.`,
      },
    ],
    isError: !killed,
  };
}

function buildWorkerListTool(registry: ResidentWorkerRegistry, threadKey: string) {
  return tool(
    "worker_list",
    "List the resident sub-agent workers owned by this Slack thread, with their status (idle / running / dead), creation time, and last-run time. Resident workers are created via spawn with resident: true + a name.",
    {},
    async () => formatWorkerList(registry, threadKey),
  );
}

function buildWorkerKillTool(registry: ResidentWorkerRegistry, threadKey: string) {
  return tool(
    "worker_kill",
    "Kill a resident sub-agent worker by name. Terminates its held-open process and frees the name for reuse. Use worker_list to see names.",
    { name: z.string().describe("Name of the resident worker to kill.") },
    async ({ name }) => killResidentWorker(registry, threadKey, name),
  );
}

/**
 * Env for spawned worker CLI subprocesses. Inherits the wormhole node's
 * process.env, then forces CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS to 2 h
 * (7,200,000 ms) unless the user has already set it.
 *
 * Why: the bundled Claude CLI runs a built-in async-agent stall watchdog
 * (default 600,000 ms = 10 min) that aborts a recursively-spawned worker's
 * MCP control stream after that much idle time. Idle here means "no
 * tool_use in flight from the SDK's view," which is exactly what happens
 * during long benches launched via `run_in_background: true` Bash +
 * ScheduleWakeup — the worker is genuinely waiting on real work, but the
 * background-bash tool_result returned in milliseconds so the SDK sees an
 * idle agent. Once the watchdog aborts, every subsequent
 * `mcp__spawn__spawn` from that worker fails synchronously with
 * "Stream closed" until the worker exits.
 *
 * 2 h covers every long task this repo actually runs (15–30 min benches,
 * multi-step Codex chains, long verifier loops). Override via env if a
 * longer bench is needed.
 */
const WORKER_STALL_TIMEOUT_MS = "7200000"; // 2 h — covers benches with comfortable margin

export function buildWorkerEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") out[k] = v;
  }
  if (!out.CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS) out.CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS = WORKER_STALL_TIMEOUT_MS;
  return out;
}
