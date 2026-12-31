import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makeHostResponse,
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
  makeQueueEntry,
  makeThreadResponse,
  makeTurnFailedEvent,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  appRpcContract,
  computeEffectiveCeilingTokens,
  parseCheckpointThreshold,
  threadInspectorStateSchema,
  type ThreadInspectorState,
} from "../src/contract.js";
import plugin, {
  freehandCheckpointParams,
  freehandRecallParams,
} from "../src/server.js";
import type { ThreadEventRow } from "../src/recall.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface TestEnv {
  eventsByThread: Map<string, ThreadEventRow[]>;
  nextSeq: number;
  backgroundTasks: Array<{
    description: string;
    itemId: string;
    stoppable: boolean;
    taskStatus: "running" | "pending" | "completed";
    taskType: string;
  }>;
  queuedMessages: Array<ReturnType<typeof makeQueueEntry>>;
  threadStatusById: Map<
    string,
    "pending" | "starting" | "active" | "idle" | "stopping" | "error"
  >;
  sourceThreadIdById: Map<string, string | null>;
  failThreadGetIds: Set<string>;
  onEventsList?: (threadId: string) => void | Promise<void>;
  pluginMetadataByThread: Map<string, Record<string, unknown>>;
  nextQueueId: number;
  deletedQueuedIds: Array<{ threadId: string; queuedMessageId: string }>;
  callOrder: string[];
  blackholeEnabled: boolean;
  systemSubscribers: Array<(ev: { entity: "system"; type: "changed"; changes: readonly string[] }) => void>;
  environmentSubscribers: Array<(ev: { entity: "environment"; type: "changed"; id?: string; changes: readonly string[] }) => void>;
  projectSubscribers: Array<(ev: { entity: "project"; type: "changed"; id?: string; changes: readonly string[] }) => void>;
  envPath: string;
  envGetCalls: number;
  projectsListCalls: number;
  pushEvent(threadId: string, event: Omit<ThreadEventRow, "id" | "seq" | "threadId" | "createdAt">): ThreadEventRow;
  hostCalls: Array<{ method: string; input: unknown; hostId: string }>;
}

async function setupServer(options?: {
  blackholeEnabled?: boolean;
  settings?: Record<string, string | number | boolean>;
}) {
  const env: TestEnv = {
    eventsByThread: new Map(),
    nextSeq: 1,
    backgroundTasks: [],
    queuedMessages: [],
    threadStatusById: new Map(),
    sourceThreadIdById: new Map(),
    failThreadGetIds: new Set(),
    pluginMetadataByThread: new Map(),
    nextQueueId: 1,
    deletedQueuedIds: [],
    callOrder: [],
    blackholeEnabled: options?.blackholeEnabled ?? false,
    systemSubscribers: [],
    environmentSubscribers: [],
    projectSubscribers: [],
    envPath: "/repo",
    envGetCalls: 0,
    projectsListCalls: 0,
    hostCalls: [],
    pushEvent(threadId, partial) {
      const seq = this.nextSeq++;
      const row = {
        id: `ev_${seq}`,
        threadId,
        seq,
        createdAt: 10_000 + seq * 100,
        ...partial,
      } as ThreadEventRow;
      const list = this.eventsByThread.get(threadId) ?? [];
      list.push(row);
      this.eventsByThread.set(threadId, list);
      return row;
    },
  };

  const host = makeHostResponse({ id: "host_1", name: "devbox", status: "connected" });

  const { bb, harness } = createFakePluginHost({
    pluginId: "freehand",
    agentSkillIds: ["freehand"],
    settings: options?.settings,
    experimental_callHostRpc: async ({ method, input, hostId }) => {
      env.hostCalls.push({ method, input, hostId });
      if (method === "syncHooks") {
        return {
          hookPath: "/tmp/freehand/meter-hook.mjs",
          agyPaths: [],
          claudePaths: [],
          codexPaths: [],
          piPaths: [],
          ompPaths: [],
          sweptSessionFiles: 0,
        };
      }
      if (method === "writeSession") {
        return { ok: true };
      }
      if (method === "deleteSession") {
        return { removed: 1 };
      }
      if (method === "getHooksStatus") {
        return {
          hookPath: "/tmp/freehand/meter-hook.mjs",
          hookFileExists: true,
          agyInstalled: true,
          claudeInstalled: true,
          codexInstalled: true,
          piInstalled: true,
          ompInstalled: true,
        };
      }
      throw new Error(`Unexpected host method: ${method}`);
    },
    sdk: {
      subscribe: ((args: { event: string; callback: (ev: unknown) => void }) => {
        if (args.event === "system:changed") {
          env.systemSubscribers.push(args.callback as TestEnv["systemSubscribers"][number]);
        } else if (args.event === "environment:changed") {
          env.environmentSubscribers.push(
            args.callback as TestEnv["environmentSubscribers"][number],
          );
        } else if (args.event === "project:changed") {
          env.projectSubscribers.push(args.callback as TestEnv["projectSubscribers"][number]);
        }
        return () => {};
      }) as never,
      plugins: {
        list: async () =>
          ({
            plugins: env.blackholeEnabled
              ? [{ id: "blackhole", enabled: true, status: "running" }]
              : [{ id: "freehand", enabled: true, status: "running" }],
          }) as never,
      },
      hosts: {
        list: async () => [host],
      },
      projects: {
        list: async () => {
          env.projectsListCalls += 1;
          return [];
        },
      },
      system: {
        machineEnvironment: async () =>
          ({
            builtInGit: { status: "disabled", statusMessage: "" },
            variables: [],
          }) as never,
      },
      environments: {
        get: async () => {
          env.envGetCalls += 1;
          return { id: "env_1", hostId: "host_1", path: env.envPath } as never;
        },
      },
      threads: {
        get: async ({ threadId }) => {
          if (env.failThreadGetIds.has(threadId)) {
            throw new Error(`Transient lookup failure for ${threadId}`);
          }
          const sourceThreadId = env.sourceThreadIdById.get(threadId) ?? null;
          return makeThreadResponse({
            id: threadId,
            projectId: "proj_1",
            environmentId: "env_1",
            providerId: "antigravity-plus",
            status: env.threadStatusById.get(threadId) ?? "idle",
            sourceThreadId,
            originKind: sourceThreadId ? "fork" : null,
          });
        },
        getPluginMetadata: async ({ threadId }) =>
          ({ metadata: env.pluginMetadataByThread.get(threadId) ?? {} }) as never,
        updatePluginMetadata: async ({ threadId, set }) => {
          const next = {
            ...(env.pluginMetadataByThread.get(threadId) ?? {}),
            ...(set ?? {}),
          };
          env.pluginMetadataByThread.set(threadId, next);
          return { metadata: next } as never;
        },
        clearContext: async ({ threadId }) => {
          env.callOrder.push(`clearContext:${threadId}`);
          env.pushEvent(threadId, {
            scope: { kind: "thread" },
            type: "thread/context/cleared",
            data: { providerThreadId: "prov_root_1" },
          } as never);
          return { ok: true };
        },
        send: async (args) => {
          const status = env.threadStatusById.get(args.threadId) ?? "idle";
          if (
            args.mode === "queue-if-active" &&
            (status === "active" || status === "starting")
          ) {
            const entry = makeQueueEntry({
              id: `q_${env.nextQueueId++}`,
              threadId: args.threadId,
              originPluginId: args.originPluginId ?? null,
              content: args.input as never,
              state: "queued",
            });
            env.queuedMessages.push(entry);
            return { ok: true, delivery: "queued", queuedMessage: entry } as never;
          }
          return { ok: true, delivery: "sent", messageSequence: 999 } as never;
        },
        experimental_backgroundTasks: {
          list: async () => ({ backgroundTasks: env.backgroundTasks }),
        },
        queuedMessages: {
          list: async ({ threadId }) =>
            env.queuedMessages.filter((q) => q.threadId === threadId),
          delete: async ({ threadId, queuedMessageId }) => {
            env.callOrder.push(`queuedMessages.delete:${threadId}:${queuedMessageId}`);
            env.deletedQueuedIds.push({ threadId, queuedMessageId });
            env.queuedMessages = env.queuedMessages.filter(
              (q) => !(q.threadId === threadId && q.id === queuedMessageId),
            );
            return { ok: true };
          },
        },
        events: {
          list: async ({ threadId, afterSeq, beforeSeq, order, types, limit }) => {
            if (env.onEventsList) {
              await env.onEventsList(threadId);
            }
            let list = [...(env.eventsByThread.get(threadId) ?? [])];
            if (afterSeq !== undefined) {
              const cursor = Number(afterSeq);
              list = list.filter((e) => e.seq > cursor);
            }
            if (beforeSeq !== undefined) {
              const upper = Number(beforeSeq);
              list = list.filter((e) => e.seq < upper);
            }
            if (types && types.length > 0) {
              const allowed = new Set(types);
              list = list.filter((e) => allowed.has(e.type));
            }
            if (order === "desc") {
              list.reverse();
            }
            const cap = limit !== undefined ? Number(limit) : 100;
            return list.slice(0, cap);
          },
        },
      },
    },
  });

  await plugin(bb);
  return { bb, harness, env };
}

describe("server.ts orchestration, guards, lifecycle, overflow recovery, and blackhole stand-down", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      await disposers.pop()!();
    }
  });

  it("keeps combined tool JSON schemas under 800 bytes and passes public-SDK-only scan", async () => {
    const schema1 = JSON.stringify(z.toJSONSchema(freehandCheckpointParams));
    const schema2 = JSON.stringify(z.toJSONSchema(freehandRecallParams));
    const combinedBytes = Buffer.byteLength(schema1 + schema2, "utf8");
    expect(combinedBytes).toBeLessThan(800);

    const scan = await experimental_scanPublicSdkOnly(PACKAGE_ROOT, {
      allow: [
        /^@\//,
        /^@radix-ui\//,
        /^sonner$/,
        /^class-variance-authority$/,
        /^clsx$/,
        /^tailwind-merge$/,
        /^better-sqlite3$/,
        /^vitest(\/|$)/,
        /^react/,
      ],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });

  it("enforces small-model gating, side-chat checkpoint support, and synchronous fork inheritance", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    // Frontier main thread gets both tools + 4-line contract
    const frontierCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_main", title: "Main", parentThreadId: null, sourceThreadId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-carbon" },
      }),
    );
    expect(frontierCfg.tools.map((t) => t.name)).toEqual([
      "freehand_checkpoint",
      "freehand_recall",
    ]);
    expect(frontierCfg.skills).toEqual(["freehand"]);
    expect(frontierCfg.instructions).toContain("FreeHand context & working memory");
    expect(frontierCfg.instructions).toContain("freehand_checkpoint({ brief, pinned?, next_step?, force? })");
    expect(frontierCfg.instructions).toContain("freehand_recall({ query, offset? })");
    expect(frontierCfg.instructions).toContain("next_step");
    expect(frontierCfg.instructions).toContain("auto-compaction");
    expect(frontierCfg.instructions).toContain("target 400k tokens");
    expect(frontierCfg.instructions).not.toContain("85%");

    // Small models get recall only by default
    for (const model of ["claude-haiku-4-5", "gemini-2.5-flash", "gpt-4o-mini", "luna-fast"]) {
      const cfg = await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({
          thread: { id: `thr_${model}`, title: null, parentThreadId: null, sourceThreadId: null },
          provider: { id: "claude-code", model },
        }),
      );
      expect(cfg.tools.map((t) => t.name)).toEqual(["freehand_recall"]);
      expect(cfg.skills).toEqual([]);
    }

    // Commit a checkpoint on thr_main so we can test fork inheritance
    env.pushEvent("thr_main", {
      scope: { kind: "thread" },
      type: "thread/tokenUsage/updated",
      data: {
        providerThreadId: "prov_root_1",
        tokenUsage: {
          modelContextWindow: 1_048_576,
          last: {
            inputTokens: 10_000,
            cachedInputTokens: 25_000,
            outputTokens: 1_000,
            reasoningOutputTokens: 0,
            totalTokens: 36_000,
          },
          total: {
            inputTokens: 10_000,
            cachedInputTokens: 25_000,
            outputTokens: 1_000,
            reasoningOutputTokens: 0,
            totalTokens: 36_000,
          },
        },
      },
    } as never);

    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { pinned: "Never drop tests", brief: "Core engine ready." },
      { threadId: "thr_main", projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_main", projectId: "proj_1", environmentId: "env_1" }),
      lastAssistantText: "Checkpoint complete.",
    });

    // Forked side-chat on a frontier model synchronously inherits pinned + brief + footer
    // and gets full checkpoint + recall tools.
    const sideChatCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_side", title: "Side", parentThreadId: null, sourceThreadId: "thr_main" },
        origin: { kind: "fork", pluginId: "side-chat" },
        provider: { id: "antigravity-plus", model: "gemini-4-carbon" },
      }),
    );
    expect(sideChatCfg.tools.map((t) => t.name)).toEqual([
      "freehand_checkpoint",
      "freehand_recall",
    ]);
    expect(sideChatCfg.skills).toEqual(["freehand"]);
    expect(sideChatCfg.instructions).toContain("Never drop tests");
    expect(sideChatCfg.instructions).toContain("Core engine ready.");
    expect(sideChatCfg.instructions).toContain("freehand_checkpoint");

    // Side-chat can commit its own independent checkpoint without mutating thr_main.
    env.pushEvent("thr_side", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_side_1" },
    } as never);
    env.pushEvent("thr_side", {
      scope: { kind: "thread" },
      type: "thread/tokenUsage/updated",
      data: {
        providerThreadId: "prov_side_1",
        tokenUsage: {
          modelContextWindow: 1_048_576,
          last: {
            inputTokens: 12_000,
            cachedInputTokens: 30_000,
            outputTokens: 1_000,
            reasoningOutputTokens: 0,
            totalTokens: 43_000,
          },
          total: {
            inputTokens: 12_000,
            cachedInputTokens: 30_000,
            outputTokens: 1_000,
            reasoningOutputTokens: 0,
            totalTokens: 43_000,
          },
        },
      },
    } as never);
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Side-chat deep dive checkpoint." },
      { threadId: "thr_side", projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_side",
        projectId: "proj_1",
        environmentId: "env_1",
        sourceThreadId: "thr_main",
        originKind: "fork",
        originPluginId: "side-chat",
      }),
      lastAssistantText: "Side-chat checkpoint complete.",
    });

    const sideState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_side" }),
    );
    expect(sideState.sessionToolsState).toBe("attached");
    expect(sideState.checkpointCount).toBe(2);
    expect(sideState.pinned).toBe("Never drop tests");
    expect(sideState.brief).toBe("Side-chat deep dive checkpoint.");

    const mainState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_main" }),
    );
    expect(mainState.checkpointCount).toBe(1);
    expect(mainState.brief).toBe("Core engine ready.");

    const sideSessionCalls = env.hostCalls.filter(
      (c) =>
        c.method === "writeSession" &&
        (c.input as { providerThreadId?: string }).providerThreadId === "prov_side_1",
    );
    expect(sideSessionCalls.length).toBeGreaterThan(0);
    expect(sideSessionCalls[sideSessionCalls.length - 1]!.input).toMatchObject({
      session: { canCheckpoint: true },
    });

    // Small-model side-chat still stays read-only (freehand_recall only) while inheriting memory.
    const smallSideChatCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: {
          id: "thr_side_small",
          title: "Side Small",
          parentThreadId: null,
          sourceThreadId: "thr_main",
        },
        origin: { kind: "fork", pluginId: "side-chat" },
        provider: { id: "antigravity-plus", model: "gemini-2.5-flash" },
      }),
    );
    expect(smallSideChatCfg.tools.map((t) => t.name)).toEqual(["freehand_recall"]);
    expect(smallSideChatCfg.skills).toEqual([]);
    expect(smallSideChatCfg.instructions).toContain("Never drop tests");
    expect(smallSideChatCfg.instructions).toContain("Core engine ready.");
    expect(smallSideChatCfg.instructions).not.toContain("freehand_checkpoint");
  });

  it("enforces background-task guard, minimum-work floor, wait-lock, mode:'start' continuation, and hop cap", async () => {
    const { harness, env } = await setupServer({ settings: { maxAutoCheckpoints: 1 } });
    disposers.push(() => harness.lifecycle.dispose());

    // 1. Live background subagent refuses checkpoint by default (unless force: true)
    env.backgroundTasks = [
      {
        description: "code reviewer subagent",
        itemId: "bg_sub_1",
        stoppable: true,
        taskStatus: "running",
        taskType: "local_subagent",
      },
    ];
    const bgRes = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "WIP" },
      { threadId: "thr_flow", projectId: "proj_1" },
    );
    expect(bgRes).toMatchObject({ isError: true });
    env.backgroundTasks = [];

    // 2. Minimum-work floor refuses next_step when <20k tokens and <4 tool calls
    const lowWorkRes = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Too early", next_step: "Keep going" },
      { threadId: "thr_flow", projectId: "proj_1" },
    );
    expect(lowWorkRes).toMatchObject({ isError: true });

    // Accrue >=20,000 tokens
    env.pushEvent("thr_flow", {
      scope: { kind: "thread" },
      type: "thread/tokenUsage/updated",
      data: {
        providerThreadId: "prov_root_1",
        tokenUsage: {
          modelContextWindow: 512_000,
          last: {
            inputTokens: 5_000,
            cachedInputTokens: 20_000,
            outputTokens: 1_000,
            reasoningOutputTokens: 0,
            totalTokens: 26_000,
          },
          total: {
            inputTokens: 5_000,
            cachedInputTokens: 20_000,
            outputTokens: 1_000,
            reasoningOutputTokens: 0,
            totalTokens: 26_000,
          },
        },
      },
    } as never);

    // 3. Stage checkpoint with next_step -> message.dispatch must wait!
    const staged = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { pinned: "Ship clean", brief: "Phase 1 done.", next_step: "Execute Phase 2" },
      { threadId: "thr_flow", projectId: "proj_1" },
    );
    expect(String(staged)).toContain("Checkpoint #1 staged");

    const dispatchHook = harness.inspection.registrations.hooks["message.dispatch"]!;
    const waitDecision = await dispatchHook(
      makeMessageDispatchHookContext({
        thread: makeThreadResponse({ id: "thr_flow", projectId: "proj_1" }),
      }),
    );
    expect(waitDecision).toEqual({
      action: "wait",
      reason: "Applying FreeHand checkpoint…",
    });

    // 4. thread.idle applies clearContext, commits CP #1, rechecks dispatch, and sends next_step with mode:"start"
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_flow", projectId: "proj_1", environmentId: "env_1" }),
      lastAssistantText: "Phase 1 summary",
    });

    expect(harness.inspection.sdk.callsTo("threads.clearContext")).toHaveLength(1);
    expect(harness.inspection.recheckCount).toBeGreaterThanOrEqual(1);
    const sendCalls = harness.inspection.sdk.callsTo("threads.send");
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]![0]).toMatchObject({
      threadId: "thr_flow",
      mode: "start",
      input: [{ type: "text", text: "Execute Phase 2", mentions: [] }],
    });

    // 5. Hop cap reached (maxAutoCheckpoints: 1, auto_continue_chain is now 1) -> next_step is folded into footer & paused!
    env.pushEvent("thr_flow", {
      scope: { kind: "thread" },
      type: "thread/tokenUsage/updated",
      data: {
        providerThreadId: "prov_root_1",
        tokenUsage: {
          modelContextWindow: 512_000,
          last: {
            inputTokens: 5_000,
            cachedInputTokens: 25_000,
            outputTokens: 1_000,
            reasoningOutputTokens: 0,
            totalTokens: 31_000,
          },
          total: {
            inputTokens: 5_000,
            cachedInputTokens: 25_000,
            outputTokens: 1_000,
            reasoningOutputTokens: 0,
            totalTokens: 31_000,
          },
        },
      },
    } as never);

    const capped = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Phase 2 done.", next_step: "Execute Phase 3" },
      { threadId: "thr_flow", projectId: "proj_1" },
    );
    expect(String(capped)).toContain("unattended hop limit 1 reached");

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_flow", projectId: "proj_1", environmentId: "env_1" }),
      lastAssistantText: "Paused for confirmation.",
    });
    // Still only 1 threads.send call (Phase 3 was NOT auto-sent)
    expect(harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);

    const stateAfterCap: ThreadInspectorState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", {
        threadId: "thr_flow",
      }),
    );
    expect(stateAfterCap.mechanicalFooter).toContain("Execute Phase 3");
    expect(stateAfterCap.mechanicalFooter).toContain("Paused for confirmation.");
  });

  it("aborts staged clear on post-stage steer, Stop interruption, or settled failure, and yields to queued messages", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    // Case A: Post-stage turn/input/accepted (user Send now steer) aborts clear
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Staged A" },
      { threadId: "thr_steer", projectId: "proj_1" },
    );
    env.pushEvent("thr_steer", {
      scope: { kind: "turn", turnId: "t1" },
      type: "turn/input/accepted",
      data: { clientRequestId: "req_steer", providerThreadId: "prov_root_1" },
    } as never);
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_steer", projectId: "proj_1", environmentId: "env_1" }),
      lastAssistantText: "Steered reply",
    });
    expect(harness.inspection.sdk.callsTo("threads.clearContext")).toHaveLength(0);

    // Case B: Post-stage system/thread/interrupted (user Stop) aborts clear
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Staged B" },
      { threadId: "thr_stop", projectId: "proj_1" },
    );
    env.pushEvent("thr_stop", {
      scope: { kind: "turn", turnId: "t1" },
      type: "system/thread/interrupted",
      data: { reason: "manual-stop" },
    } as never);
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_stop", projectId: "proj_1", environmentId: "env_1" }),
      lastAssistantText: null,
    });
    expect(harness.inspection.sdk.callsTo("threads.clearContext")).toHaveLength(0);

    // Case C: Non-idle settlement (failed) releases pending_checkpoint wait-lock
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Staged C" },
      { threadId: "thr_fail", projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "thr_fail", projectId: "proj_1", status: "error" }),
      error: "network drop",
    });
    const dispatchHook = harness.inspection.registrations.hooks["message.dispatch"]!;
    const dispatchAfterFail = await dispatchHook(
      makeMessageDispatchHookContext({
        thread: makeThreadResponse({ id: "thr_fail", projectId: "proj_1" }),
      }),
    );
    expect(dispatchAfterFail).toEqual({ action: "proceed" });

    // Case D: Queued user message yields (commits CP & clears context, does NOT send next_step)
    env.pushEvent("thr_q", {
      scope: { kind: "thread" },
      type: "thread/tokenUsage/updated",
      data: {
        providerThreadId: "prov_root_1",
        tokenUsage: {
          modelContextWindow: 512_000,
          last: {
            inputTokens: 25_000,
            cachedInputTokens: 0,
            outputTokens: 1_000,
            reasoningOutputTokens: 0,
            totalTokens: 26_000,
          },
          total: {
            inputTokens: 25_000,
            cachedInputTokens: 0,
            outputTokens: 1_000,
            reasoningOutputTokens: 0,
            totalTokens: 26_000,
          },
        },
      },
    } as never);
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Staged Q", next_step: "Should yield" },
      { threadId: "thr_q", projectId: "proj_1" },
    );
    env.queuedMessages = [makeQueueEntry({ threadId: "thr_q" })];
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_q", projectId: "proj_1", environmentId: "env_1" }),
      lastAssistantText: "Done before queued message",
    });
    expect(harness.inspection.sdk.callsTo("threads.clearContext")).toHaveLength(1);
    expect(harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
    const qState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_q" }),
    );
    expect(qState.mechanicalFooter).toContain("Should yield");
  });

  it("detects manual thread/context/cleared and resets active working memory while preserving recall", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { pinned: "Stay crisp", brief: "Before manual clear." },
      { threadId: "thr_manual", projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_manual", projectId: "proj_1", environmentId: "env_1" }),
      lastAssistantText: "Saved.",
    });

    // Simulate a subsequent manual `bb thread clear`
    env.pushEvent("thr_manual", {
      scope: { kind: "thread" },
      type: "thread/context/cleared",
      data: { providerThreadId: "prov_root_1" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({ id: "thr_manual", projectId: "proj_1", environmentId: "env_1" }),
      sequence: env.nextSeq - 1,
    });

    const state = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_manual" }),
    );
    expect(state.activeMemory).toBe(false);
    expect(state.pinned).toBeNull();
    expect(state.brief).toBeNull();

    // Prior checkpoint remains searchable via freehand_recall
    const recalled = await harness.behavior.callAgentTool(
      "freehand_recall",
      { query: "checkpoint:1" },
      { threadId: "thr_manual", projectId: "proj_1" },
    );
    expect(String(recalled)).toContain("Before manual clear.");
  });

  it("recovers once on context-window-exceeded without looping on a second failure", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    env.pushEvent("thr_ovf", {
      scope: { kind: "thread" },
      type: "client/turn/requested",
      data: {
        direction: "outbound",
        requestId: "req_ovf_1",
        initiator: "user",
        senderThreadId: null,
        source: "tell",
        target: { kind: "new-turn" },
        execution: {
          model: "gemini-4-carbon",
          permissionMode: "accept-edits",
          reasoningLevel: "high",
          serviceTier: "default",
          source: "client/turn/requested",
        },
        input: [{ type: "text", text: "Fix the memory leak in worker.ts", mentions: [] }],
        request: { method: "turn/start", params: {} },
      },
    } as never);

    // First context-window-exceeded -> clears context & re-dispatches exact input + execution overrides
    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({
        threadId: "thr_ovf",
        requestId: "req_ovf_1",
        originPluginId: null,
        errorInfo: {
          category: "context-window-exceeded",
          message: "Context limit exceeded",
        } as never,
      }),
    );

    expect(harness.inspection.sdk.callsTo("threads.clearContext")).toHaveLength(1);
    const sends = harness.inspection.sdk.callsTo("threads.send");
    expect(sends).toHaveLength(1);
    expect(sends[0]![0]).toMatchObject({
      threadId: "thr_ovf",
      mode: "start",
      model: "gemini-4-carbon",
      reasoningLevel: "high",
      permissionMode: "accept-edits",
      input: [{ type: "text", text: "Fix the memory leak in worker.ts", mentions: [] }],
    });

    // Second consecutive failure before thread.idle must NOT trigger another recovery loop!
    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({
        threadId: "thr_ovf",
        requestId: "req_ovf_2",
        originPluginId: null,
        errorInfo: {
          category: "context-window-exceeded",
          message: "Still too large",
        } as never,
      }),
    );
    expect(harness.inspection.sdk.callsTo("threads.clearContext")).toHaveLength(1);
    expect(harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
  });

  it("stands down cleanly when blackhole is enabled and toggles dynamically on plugins-changed", async () => {
    const { harness, env } = await setupServer({ blackholeEnabled: true });
    disposers.push(() => harness.lifecycle.dispose());

    const svc = harness.behavior.runService("startup-reconcile");
    await svc.done;

    const pausedCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_bh", title: null, parentThreadId: null, sourceThreadId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-carbon" },
      }),
    );
    expect(pausedCfg).toEqual({ tools: [], skills: [], instructions: null });

    const statusOut = await harness.behavior.runCli(["meter"]);
    expect(statusOut.exitCode).toBe(0);
    expect(statusOut.stdout).toContain("PAUSED");
    expect(statusOut.stdout).toContain("Blackhole");

    // Disable blackhole and fire system:changed -> plugins-changed
    env.blackholeEnabled = false;
    for (const cb of env.systemSubscribers) {
      cb({ entity: "system", type: "changed", changes: ["plugins-changed"] });
    }
    await new Promise((r) => setTimeout(r, 20));

    const activeCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_bh", title: null, parentThreadId: null, sourceThreadId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-carbon" },
      }),
    );
    expect(activeCfg.tools.map((t) => t.name)).toEqual([
      "freehand_checkpoint",
      "freehand_recall",
    ]);

    // CLI hooks uninstall + thread.deleted cleanup
    const uninstallOut = await harness.behavior.runCli(["hooks", "uninstall"]);
    expect(uninstallOut.exitCode).toBe(0);
    expect(uninstallOut.stdout).toContain("uninstalled");

    // Warm manual checkpoint records triggerKind === "user_warm"
    await harness.behavior.callRpc("triggerCheckpoint", {
      threadId: "thr_warm",
      recover: false,
    });
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Manual warm brief" },
      { threadId: "thr_warm", projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_warm", projectId: "proj_1", environmentId: "env_1" }),
      lastAssistantText: "Done.",
    });
    const warmState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_warm" }),
    );
    expect(warmState.checkpoints[0]?.triggerKind).toBe("user_warm");
  });

  it("refreshes envCache on environment:changed and 30s TTL expiry, and caches scanned project env dirs", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    const svc = harness.behavior.runService("startup-reconcile");
    await svc.done;

    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    try {
      const makeFileChange = (filePath: string) => ({
        scope: { kind: "turn", turnId: "t1" },
        type: "item/completed",
        data: {
          providerThreadId: "prov_root_1",
          item: {
            type: "fileChange",
            id: `fc_${filePath}`,
            status: "completed",
            approvalStatus: null,
            changes: [{ kind: "update", path: filePath, diff: "+ok" }],
          },
        },
      });

      env.envPath = "/repo-v1";
      env.pushEvent("thr_env", makeFileChange("/repo-v1/src/a.ts") as never);
      await harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: makeThreadResponse({ id: "thr_env", projectId: "proj_1", environmentId: "env_1" }),
        sequence: env.nextSeq - 1,
      });
      expect(env.envGetCalls).toBe(1);

      // Within TTL: reuses cached environment info
      env.pushEvent("thr_env", makeFileChange("/repo-v1/src/b.ts") as never);
      await harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: makeThreadResponse({ id: "thr_env", projectId: "proj_1", environmentId: "env_1" }),
        sequence: env.nextSeq - 1,
      });
      expect(env.envGetCalls).toBe(1);

      // environment:changed evicts env_1 immediately
      env.envPath = "/repo-v2";
      for (const cb of env.environmentSubscribers) {
        cb({ entity: "environment", type: "changed", id: "env_1", changes: [] });
      }
      env.pushEvent("thr_env", makeFileChange("/repo-v2/src/c.ts") as never);
      await harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: makeThreadResponse({ id: "thr_env", projectId: "proj_1", environmentId: "env_1" }),
        sequence: env.nextSeq - 1,
      });
      expect(env.envGetCalls).toBe(2);

      // Advancing past 30s TTL refreshes env_1 even without an event
      fakeNow += 31_000;
      env.envPath = "/repo-v3";
      env.pushEvent("thr_env", makeFileChange("/repo-v3/src/d.ts") as never);
      await harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: makeThreadResponse({ id: "thr_env", projectId: "proj_1", environmentId: "env_1" }),
        sequence: env.nextSeq - 1,
      });
      expect(env.envGetCalls).toBe(3);

      const touched = await harness.behavior.callAgentTool(
        "freehand_recall",
        { query: "mode:touched" },
        { threadId: "thr_env", projectId: "proj_1" },
      );
      expect(String(touched)).toContain("src/a.ts");
      expect(String(touched)).toContain("src/c.ts");
      expect(String(touched)).toContain("src/d.ts");

      // Repeated status checks within 30s reuse cached scanned project dirs
      const beforeStatusCalls = env.projectsListCalls;
      await harness.behavior.runCli(["status"]);
      await harness.behavior.runCli(["status"]);
      expect(env.projectsListCalls).toBe(beforeStatusCalls + 1);

      // project:changed invalidates the scanned env cache
      for (const cb of env.projectSubscribers) {
        cb({ entity: "project", type: "changed", id: "proj_1", changes: [] });
      }
      await harness.behavior.runCli(["status"]);
      expect(env.projectsListCalls).toBe(beforeStatusCalls + 2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("clears warm_checkpoint_requested when forgetWorkingMemory runs", async () => {
    const { harness } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    await harness.behavior.callRpc("triggerCheckpoint", {
      threadId: "thr_forget_warm",
      recover: false,
    });
    await harness.behavior.callRpc("forgetWorkingMemory", {
      threadId: "thr_forget_warm",
    });

    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Agent-initiated checkpoint after forget" },
      { threadId: "thr_forget_warm", projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_forget_warm",
        projectId: "proj_1",
        environmentId: "env_1",
      }),
      lastAssistantText: "Done.",
    });

    const state = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_forget_warm" }),
    );
    expect(state.checkpoints).toHaveLength(1);
    expect(state.checkpoints[0]?.triggerKind).toBe("agent");
  });

  it("sends hidden agent-only warm checkpoint on idle thread with queue-if-active and records user_warm", async () => {
    const { harness } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    const res = await harness.behavior.callRpc("triggerCheckpoint", {
      threadId: "thr_idle_warm",
      recover: false,
    });
    expect(res).toEqual({
      ok: true,
      mode: "warm_prompt",
      delivery: "sent",
      message: "Started FreeHand checkpoint.",
    });

    const sends = harness.inspection.sdk.callsTo("threads.send");
    expect(sends).toHaveLength(1);
    expect(sends[0]![0]).toMatchObject({
      threadId: "thr_idle_warm",
      mode: "queue-if-active",
      originPluginId: "freehand",
      input: [
        {
          type: "text",
          mentions: [],
          visibility: "agent-only",
        },
      ],
    });
    const sentPart = (
      sends[0]![0] as { input: Array<{ type: string; text?: string; visibility?: string }> }
    ).input[0]!;
    expect(sentPart.text).toContain("FreeHand working-memory checkpoint");

    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Idle warm checkpoint brief" },
      { threadId: "thr_idle_warm", projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_idle_warm",
        projectId: "proj_1",
        environmentId: "env_1",
      }),
      lastAssistantText: "Checkpointed.",
    });

    const state = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_idle_warm" }),
    );
    expect(state.queuedWarmCheckpoint).toBe(false);
    expect(state.checkpoints).toHaveLength(1);
    expect(state.checkpoints[0]?.triggerKind).toBe("user_warm");
  });

  it("queues warm checkpoint on active thread, deduplicates clicks, and preserves user_warm across Turn 1 idle into Turn 2 dispatch", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    env.threadStatusById.set("thr_active_warm", "active");

    const first = await harness.behavior.callRpc("triggerCheckpoint", {
      threadId: "thr_active_warm",
      recover: false,
    });
    expect(first).toEqual({
      ok: true,
      mode: "warm_prompt",
      delivery: "queued",
      message: "Queued FreeHand checkpoint for when the current turn finishes.",
    });
    expect(harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);

    const queuedState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_active_warm" }),
    );
    expect(queuedState.queuedWarmCheckpoint).toBe(true);

    // Repeated click while queued deduplicates without calling threads.send again
    const second = await harness.behavior.callRpc("triggerCheckpoint", {
      threadId: "thr_active_warm",
      recover: false,
    });
    expect(second).toEqual({
      ok: true,
      mode: "warm_prompt",
      delivery: "queued",
      message: "FreeHand checkpoint is already queued for when the current turn finishes.",
    });
    expect(harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);

    // Turn 1 finishes without staging a checkpoint -> thread.idle must NOT lose the queued warm intent
    env.threadStatusById.set("thr_active_warm", "idle");
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_active_warm",
        projectId: "proj_1",
        environmentId: "env_1",
      }),
      lastAssistantText: "Turn 1 done.",
    });

    // BB drains the queued warm checkpoint into Turn 2 via message.dispatch
    const queuedEntry = env.queuedMessages.find((q) => q.threadId === "thr_active_warm")!;
    expect(queuedEntry).toBeDefined();
    env.queuedMessages = env.queuedMessages.filter((q) => q.id !== queuedEntry.id);
    env.threadStatusById.set("thr_active_warm", "active");

    const dispatchHook = harness.inspection.registrations.hooks["message.dispatch"]!;
    const dispatchDecision = await dispatchHook(
      makeMessageDispatchHookContext({
        thread: makeThreadResponse({ id: "thr_active_warm", projectId: "proj_1" }),
        originPluginId: "freehand",
        input: {
          blocks: queuedEntry.content,
          text: "",
        },
        queuedMessages: [queuedEntry],
      }),
    );
    expect(dispatchDecision).toEqual({ action: "proceed" });

    // Agent stages checkpoint during Turn 2, then Turn 2 goes idle
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Turn 2 warm brief" },
      { threadId: "thr_active_warm", projectId: "proj_1" },
    );
    env.threadStatusById.set("thr_active_warm", "idle");
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_active_warm",
        projectId: "proj_1",
        environmentId: "env_1",
      }),
      lastAssistantText: "Turn 2 checkpointed.",
    });

    const finalState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_active_warm" }),
    );
    expect(finalState.queuedWarmCheckpoint).toBe(false);
    expect(finalState.checkpoints).toHaveLength(1);
    expect(finalState.checkpoints[0]?.triggerKind).toBe("user_warm");
  });

  it("cancels redundant queued warm checkpoint before clearContext when agent autonomously checkpoints during Turn 1", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    env.threadStatusById.set("thr_auto_race", "active");

    const queuedRes = await harness.behavior.callRpc("triggerCheckpoint", {
      threadId: "thr_auto_race",
      recover: false,
    });
    expect(queuedRes).toMatchObject({ ok: true, mode: "warm_prompt", delivery: "queued" });
    expect(env.queuedMessages).toHaveLength(1);
    const queuedId = env.queuedMessages[0]!.id;

    // Agent autonomously calls freehand_checkpoint during Turn 1
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Autonomous Turn 1 brief" },
      { threadId: "thr_auto_race", projectId: "proj_1" },
    );

    env.threadStatusById.set("thr_auto_race", "idle");
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_auto_race",
        projectId: "proj_1",
        environmentId: "env_1",
      }),
      lastAssistantText: "Autonomous checkpoint done.",
    });

    expect(env.deletedQueuedIds).toEqual([
      { threadId: "thr_auto_race", queuedMessageId: queuedId },
    ]);
    expect(env.queuedMessages).toHaveLength(0);

    const deleteIdx = env.callOrder.indexOf(`queuedMessages.delete:thr_auto_race:${queuedId}`);
    const clearIdx = env.callOrder.indexOf("clearContext:thr_auto_race");
    expect(deleteIdx).toBeGreaterThanOrEqual(0);
    expect(clearIdx).toBeGreaterThan(deleteIdx);

    const state = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_auto_race" }),
    );
    expect(state.queuedWarmCheckpoint).toBe(false);
    expect(state.checkpoints).toHaveLength(1);
    expect(state.checkpoints[0]?.triggerKind).toBe("agent");
  });

  it("cancels queued warm checkpoint on forgetWorkingMemory and refuses invalid thread states or disabled threads", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    env.threadStatusById.set("thr_forget_q", "active");
    await harness.behavior.callRpc("triggerCheckpoint", {
      threadId: "thr_forget_q",
      recover: false,
    });
    expect(env.queuedMessages).toHaveLength(1);

    await harness.behavior.callRpc("forgetWorkingMemory", {
      threadId: "thr_forget_q",
    });
    expect(env.queuedMessages).toHaveLength(0);

    // Refuses disabled threads
    await harness.behavior.callRpc("setThreadEnabled", {
      threadId: "thr_disabled",
      enabled: false,
    });
    await expect(
      harness.behavior.callRpc("triggerCheckpoint", {
        threadId: "thr_disabled",
        recover: false,
      }),
    ).rejects.toThrow("FreeHand is disabled for this thread.");

    // Refuses pending, stopping, and error states
    env.threadStatusById.set("thr_pending", "pending");
    await expect(
      harness.behavior.callRpc("triggerCheckpoint", {
        threadId: "thr_pending",
        recover: false,
      }),
    ).rejects.toThrow("Thread has not started yet; nothing to checkpoint.");

    env.threadStatusById.set("thr_stopping", "stopping");
    await expect(
      harness.behavior.callRpc("triggerCheckpoint", {
        threadId: "thr_stopping",
        recover: false,
      }),
    ).rejects.toThrow("Thread is currently stopping");

    env.threadStatusById.set("thr_error", "error");
    await expect(
      harness.behavior.callRpc("triggerCheckpoint", {
        threadId: "thr_error",
        recover: false,
      }),
    ).rejects.toThrow("Thread is in error state");
  });

  it("carries over live local_bash background commands across checkpoint without re-carrying across CP #2", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    env.pushEvent("thr_carry", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_carry_1" },
    } as never);
    env.pushEvent("thr_carry", {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/completed",
      data: {
        providerThreadId: "prov_carry_1",
        item: {
          type: "commandExecution",
          id: "cmd_http_1",
          command: "python3 -m http.server 18426 --bind 127.0.0.1",
          cwd: "/repo",
          status: "completed",
          approvalStatus: null,
          exitCode: 0,
        },
      },
    } as never);
    env.pushEvent("thr_carry", {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/started",
      data: {
        providerThreadId: "prov_carry_1",
        item: {
          type: "backgroundTask",
          id: "bg_http_1",
          familyId: "task_147",
          taskType: "local_bash",
          description: "Start gesture prototype HTTP server",
          status: "pending",
          taskStatus: "running",
          skipTranscript: false,
          foreground: false,
          outputFile: "/tmp/tasks/task-147.log",
          parentToolCallId: "cmd_http_1",
        },
      },
    } as never);

    env.backgroundTasks = [
      {
        description: "Start gesture prototype HTTP server",
        itemId: "bg_http_1",
        stoppable: false,
        taskStatus: "running",
        taskType: "local_bash",
      },
    ];

    const staged = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { pinned: "Prototype IME", brief: "Phase 1 prototype ready." },
      { threadId: "thr_carry", projectId: "proj_1" },
    );
    expect(String(staged)).toContain("Checkpoint #1 staged");

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_carry",
        projectId: "proj_1",
        environmentId: "env_1",
      }),
      lastAssistantText: "Checkpointed with dev server running.",
    });

    const cp1State = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_carry" }),
    );
    expect(cp1State.checkpointCount).toBe(1);
    expect(cp1State.lastCheckpointError).toBeNull();
    expect(cp1State.mechanicalFooter).toContain("Carried-over background commands (1):");
    expect(cp1State.mechanicalFooter).toContain("Start gesture prototype HTTP server");
    expect(cp1State.mechanicalFooter).toContain("python3 -m http.server 18426 --bind 127.0.0.1");
    expect(cp1State.mechanicalFooter).toContain("/tmp/tasks/task-147.log");

    // Second checkpoint while the pre-CP #1 timeline card remains unclosed does NOT re-carry it forever
    const staged2 = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Phase 2 layout comparison ready." },
      { threadId: "thr_carry", projectId: "proj_1" },
    );
    expect(String(staged2)).toContain("Checkpoint #2 staged");
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_carry",
        projectId: "proj_1",
        environmentId: "env_1",
      }),
      lastAssistantText: "Phase 2 checkpointed.",
    });

    const cp2State = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_carry" }),
    );
    expect(cp2State.checkpointCount).toBe(2);
    expect(cp2State.mechanicalFooter).not.toContain("Carried-over background commands");
  });

  it("ignores stale pre-reload background tasks (both local_bash and local_subagent) across thread/identity reload", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    env.pushEvent("thr_zombie", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_z_1" },
    } as never);
    env.pushEvent("thr_zombie", {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/started",
      data: {
        providerThreadId: "prov_z_1",
        item: {
          type: "backgroundTask",
          id: "bg_old_bash",
          taskType: "local_bash",
          description: "Old orphaned HTTP server",
          status: "pending",
          taskStatus: "running",
          skipTranscript: false,
          foreground: false,
        },
      },
    } as never);
    env.pushEvent("thr_zombie", {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/started",
      data: {
        providerThreadId: "prov_z_1",
        item: {
          type: "backgroundTask",
          id: "bg_old_sub",
          taskType: "local_subagent",
          description: "Old orphaned subagent",
          status: "pending",
          taskStatus: "running",
          skipTranscript: false,
          foreground: false,
        },
      },
    } as never);
    // Provider session reloaded later (wiping tracker without closing timeline items)
    env.pushEvent("thr_zombie", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_z_1" },
    } as never);

    env.backgroundTasks = [
      {
        description: "Old orphaned HTTP server",
        itemId: "bg_old_bash",
        stoppable: false,
        taskStatus: "running",
        taskType: "local_bash",
      },
      {
        description: "Old orphaned subagent",
        itemId: "bg_old_sub",
        stoppable: false,
        taskStatus: "running",
        taskType: "local_subagent",
      },
    ];

    const staged = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Clean brief despite pre-reload zombies." },
      { threadId: "thr_zombie", projectId: "proj_1" },
    );
    expect(String(staged)).toContain("Checkpoint #1 staged");

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_zombie",
        projectId: "proj_1",
        environmentId: "env_1",
      }),
      lastAssistantText: "Done.",
    });

    const state = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_zombie" }),
    );
    expect(state.checkpointCount).toBe(1);
    expect(state.mechanicalFooter).not.toContain("Old orphaned");
  });

  it("surfaces lastCheckpointError, salvages rejected draft brief on manual --recover, and supports force:true subagent override", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    env.backgroundTasks = [
      {
        description: "Active researcher subagent",
        itemId: "bg_live_sub",
        stoppable: false,
        taskStatus: "running",
        taskType: "local_subagent",
      },
    ];

    // 1. Warm checkpoint turn hits active subagent refusal and ends idle -> surfaces lastCheckpointError
    await harness.behavior.callRpc("triggerCheckpoint", {
      threadId: "thr_salvage",
      recover: false,
    });
    const refused = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      {
        pinned: "Keep strict proofs",
        brief: "Synthesized 20k-word Plamondon gesture findings.",
      },
      { threadId: "thr_salvage", projectId: "proj_1" },
    );
    expect(refused).toMatchObject({ isError: true });

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_salvage",
        projectId: "proj_1",
        environmentId: "env_1",
      }),
      lastAssistantText: "Blocked by active subagent.",
    });

    const errState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_salvage" }),
    );
    expect(errState.lastCheckpointError).toContain("Active researcher subagent");

    // 2. Manual --recover salvages the model-authored draft pinned + brief instead of generic overflow copy
    const recRes = await harness.behavior.callRpc("triggerCheckpoint", {
      threadId: "thr_salvage",
      recover: true,
    });
    expect(recRes).toMatchObject({
      ok: true,
      mode: "overflow_recovery",
      delivery: "recovered",
    });

    const recoveredState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_salvage" }),
    );
    expect(recoveredState.checkpointCount).toBe(1);
    expect(recoveredState.lastCheckpointError).toBeNull();
    expect(recoveredState.pinned).toBe("Keep strict proofs");
    expect(recoveredState.brief).toBe("Synthesized 20k-word Plamondon gesture findings.");
    expect(recoveredState.mechanicalFooter).toContain(
      '**Aborted background subagents on clear (1):** "Active researcher subagent"',
    );

    // 3. Passing force: true aborts live subagent intentionally and records it in footer
    const forced = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Forced checkpoint past subagent.", force: true },
      { threadId: "thr_force_sub", projectId: "proj_1" },
    );
    expect(String(forced)).toContain("Checkpoint #1 staged");
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_force_sub",
        projectId: "proj_1",
        environmentId: "env_1",
      }),
      lastAssistantText: "Forced checkpoint complete.",
    });
    const forcedState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_force_sub" }),
    );
    expect(forcedState.checkpointCount).toBe(1);
    expect(forcedState.mechanicalFooter).toContain(
      '**Aborted background subagents on clear (1):** "Active researcher subagent"',
    );
  });

  it("clamps oversized autoCompactTokens, clears stale values on null snapshots, and prints percentages in CLI status", async () => {
    expect(computeEffectiveCeilingTokens("claude-code", 200_000, 967_000)).toBe(200_000);
    expect(computeEffectiveCeilingTokens("claude-code", 1_000_000, 400_000)).toBe(400_000);

    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    env.pushEvent("thr_ctx", {
      scope: { kind: "thread" },
      type: "thread/contextWindowUsage/updated",
      data: {
        providerThreadId: "prov_ctx_1",
        contextWindowUsage: {
          usedTokens: 256_000,
          modelContextWindow: 1_048_576,
          estimated: false,
          snapshot: {
            capturedAt: "2026-12-17T00:00:00.000Z",
            providerSessionId: "prov_ctx_1",
            providerTurnId: null,
            model: "claude-opus-4-6",
            usedTokens: 256_000,
            contextWindowTokens: 1_048_576,
            autoCompactAtTokens: 512_000,
            estimated: false,
            categories: [],
          },
        },
      },
    } as never);

    const statusAuto = await harness.behavior.runCli(["status", "thr_ctx"]);
    expect(statusAuto.exitCode).toBe(0);
    expect(statusAuto.stdout).toContain("Context: 256k / 512k auto-compact (50%, 1.05M max)");

    // Switching to a snapshot with autoCompactAtTokens: null clears the previous ceiling.
    env.pushEvent("thr_ctx", {
      scope: { kind: "thread" },
      type: "thread/contextWindowUsage/updated",
      data: {
        providerThreadId: "prov_ctx_1",
        contextWindowUsage: {
          usedTokens: 100_000,
          modelContextWindow: 200_000,
          estimated: false,
          snapshot: {
            capturedAt: "2026-12-17T00:01:00.000Z",
            providerSessionId: "prov_ctx_1",
            providerTurnId: null,
            model: "claude-sonnet-4-5",
            usedTokens: 100_000,
            contextWindowTokens: 200_000,
            autoCompactAtTokens: null,
            estimated: false,
            categories: [],
          },
        },
      },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_ctx",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "claude-code",
      }),
      sequence: env.nextSeq - 1,
    });

    const afterNull = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_ctx" }),
    );
    expect(afterNull.autoCompactTokens).toBeNull();
    expect(afterNull.effectiveCeilingTokens).toBe(200_000);
  });

  it("keeps contextWindowUsage usedTokens authoritative over turn-cumulative tokenUsage and scales cache share accurately", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    // Exact captured sequence: contextWindowUsage reports live window (370,530),
    // followed by end-of-turn tokenUsage summing 2 LLM calls (739,996 total, 367,112 cache read = ~50%).
    env.pushEvent("thr_usage_bug", {
      scope: { kind: "thread" },
      type: "thread/contextWindowUsage/updated",
      data: {
        providerThreadId: "prov_u1",
        contextWindowUsage: {
          usedTokens: 370_530,
          modelContextWindow: 1_048_576,
          estimated: false,
        },
      },
    } as never);
    env.pushEvent("thr_usage_bug", {
      scope: { kind: "turn", turnId: "t1" },
      type: "thread/tokenUsage/updated",
      data: {
        providerThreadId: "prov_u1",
        tokenUsage: {
          modelContextWindow: 1_048_576,
          last: {
            totalTokens: 739_996,
            inputTokens: 371_788,
            cachedInputTokens: 367_112,
            cacheReadInputTokens: 367_112,
            cacheWriteInputTokens: 0,
            outputTokens: 1_096,
            reasoningOutputTokens: 651,
          },
          total: {
            totalTokens: 739_996,
            inputTokens: 371_788,
            cachedInputTokens: 367_112,
            cacheReadInputTokens: 367_112,
            cacheWriteInputTokens: 0,
            outputTokens: 1_096,
            reasoningOutputTokens: 651,
          },
        },
      },
    } as never);

    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_usage_bug",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: env.nextSeq - 1,
    });

    const state1 = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_usage_bug" }),
    );
    expect(state1.lastUsedTokens).toBe(370_530);
    expect(Math.round((state1.lastCachedTokens / state1.lastUsedTokens) * 100)).toBe(50);

    // Multi-step warm turn: 100k live context, 5 LLM calls (500k total, 390k cache read = 78%).
    // Raw 390k against 100k would wrongly clamp to 100%; scaled cache stays 78%.
    env.pushEvent("thr_usage_bug", {
      scope: { kind: "thread" },
      type: "thread/contextWindowUsage/updated",
      data: {
        providerThreadId: "prov_u1",
        contextWindowUsage: {
          usedTokens: 100_000,
          modelContextWindow: 1_048_576,
          estimated: false,
        },
      },
    } as never);
    env.pushEvent("thr_usage_bug", {
      scope: { kind: "turn", turnId: "t2" },
      type: "thread/tokenUsage/updated",
      data: {
        providerThreadId: "prov_u1",
        tokenUsage: {
          modelContextWindow: 1_048_576,
          last: {
            totalTokens: 500_000,
            inputTokens: 100_000,
            cachedInputTokens: 390_000,
            cacheReadInputTokens: 390_000,
            cacheWriteInputTokens: 0,
            outputTokens: 10_000,
            reasoningOutputTokens: 0,
          },
          total: {
            totalTokens: 1_239_996,
            inputTokens: 471_788,
            cachedInputTokens: 757_112,
            cacheReadInputTokens: 757_112,
            cacheWriteInputTokens: 0,
            outputTokens: 11_096,
            reasoningOutputTokens: 651,
          },
        },
      },
    } as never);

    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_usage_bug",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: env.nextSeq - 1,
    });

    const state2 = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_usage_bug" }),
    );
    expect(state2.lastUsedTokens).toBe(100_000);
    expect(Math.round((state2.lastCachedTokens / state2.lastUsedTokens) * 100)).toBe(78);

    // Provider compaction resets cached tokens so stale pre-compaction cache counts do not carry over.
    env.pushEvent("thr_usage_bug", {
      scope: { kind: "thread" },
      type: "thread/compacted",
      data: { providerThreadId: "prov_u1" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_usage_bug",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: env.nextSeq - 1,
    });
    const afterCompact = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_usage_bug" }),
    );
    expect(afterCompact.lastCachedTokens).toBe(0);

    // Reverse arrival order (tokenUsage first, then contextWindowUsage) rescales cached tokens into window units.
    env.pushEvent("thr_usage_rev", {
      scope: { kind: "turn", turnId: "t1" },
      type: "thread/tokenUsage/updated",
      data: {
        providerThreadId: "prov_rev_1",
        tokenUsage: {
          modelContextWindow: 1_048_576,
          last: {
            totalTokens: 739_996,
            inputTokens: 371_788,
            cachedInputTokens: 367_112,
            cacheReadInputTokens: 367_112,
            cacheWriteInputTokens: 0,
            outputTokens: 1_096,
            reasoningOutputTokens: 0,
          },
          total: {
            totalTokens: 739_996,
            inputTokens: 371_788,
            cachedInputTokens: 367_112,
            cacheReadInputTokens: 367_112,
            cacheWriteInputTokens: 0,
            outputTokens: 1_096,
            reasoningOutputTokens: 0,
          },
        },
      },
    } as never);
    env.pushEvent("thr_usage_rev", {
      scope: { kind: "thread" },
      type: "thread/contextWindowUsage/updated",
      data: {
        providerThreadId: "prov_rev_1",
        contextWindowUsage: {
          usedTokens: 370_530,
          modelContextWindow: 1_048_576,
          estimated: false,
        },
      },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_usage_rev",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: env.nextSeq - 1,
    });
    const revState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_usage_rev" }),
    );
    expect(revState.lastUsedTokens).toBe(370_530);
    expect(Math.round((revState.lastCachedTokens / revState.lastUsedTokens) * 100)).toBe(50);
  });

  it("tracks sessionToolsState (unattached -> attached / read_only) and propagates canCheckpoint in host session snapshots", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    // 1. Thread starts without configure() running (e.g. created during plugin reload or before install)
    env.pushEvent("thr_unattached", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_unattached" },
    } as never);
    env.pushEvent("thr_unattached", {
      scope: { kind: "thread" },
      type: "thread/contextWindowUsage/updated",
      data: {
        providerThreadId: "prov_unattached",
        contextWindowUsage: {
          usedTokens: 350_000,
          modelContextWindow: 1_048_576,
          estimated: false,
        },
      },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_unattached",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: env.nextSeq - 1,
    });

    const beforeCfgState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_unattached" }),
    );
    expect(beforeCfgState.sessionToolsState).toBe("unattached");

    const writeBefore = [...env.hostCalls]
      .reverse()
      .find((c) => c.method === "writeSession");
    expect(writeBefore?.input).toMatchObject({
      providerThreadId: "prov_unattached",
      session: { canCheckpoint: false },
    });

    const statusUnattached = await harness.behavior.runCli(["status", "thr_unattached"]);
    expect(statusUnattached.exitCode).toBe(0);
    expect(statusUnattached.stdout).toContain("Session tools: NOT attached");

    // 2. Session resumes and configure() attaches full FreeHand tools
    await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_unattached", title: "Resumed", parentThreadId: null, sourceThreadId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
      }),
    );

    const afterCfgState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_unattached" }),
    );
    expect(afterCfgState.sessionToolsState).toBe("attached");

    // Next turn event syncs session snapshot with canCheckpoint: true
    env.pushEvent("thr_unattached", {
      scope: { kind: "turn", turnId: "t2" },
      type: "turn/started",
      data: { providerThreadId: "prov_unattached", turnId: "t2" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_unattached",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: env.nextSeq - 1,
    });

    const writeAfter = [...env.hostCalls]
      .reverse()
      .find((c) => c.method === "writeSession");
    expect(writeAfter?.input).toMatchObject({
      providerThreadId: "prov_unattached",
      session: { model: "gemini-4-neon", canCheckpoint: true },
    });

    const statusAttached = await harness.behavior.runCli(["status", "thr_unattached"]);
    expect(statusAttached.stdout).toContain("Session tools: attached");

    // 3. Small-model thread gets read_only state and canCheckpoint: false
    await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_small", title: "Small", parentThreadId: null, sourceThreadId: null },
        provider: { id: "claude-code", model: "claude-haiku-4-5" },
      }),
    );
    const smallState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_small" }),
    );
    expect(smallState.sessionToolsState).toBe("read_only");
  });

  it("parses checkpointThreshold (% / token count / off) and syncs contract, host snapshots, and CLI status", async () => {
    expect(parseCheckpointThreshold("65%")).toEqual({ kind: "percent", percent: 65 });
    expect(parseCheckpointThreshold("400k")).toEqual({ kind: "tokens", tokens: 400_000 });
    expect(parseCheckpointThreshold("0.4M")).toEqual({ kind: "tokens", tokens: 400_000 });
    expect(parseCheckpointThreshold("400_000")).toEqual({ kind: "tokens", tokens: 400_000 });
    expect(parseCheckpointThreshold("off")).toEqual({ kind: "off" });
    expect(parseCheckpointThreshold("65")).toBeNull();
    expect(parseCheckpointThreshold("5%")).toBeNull();
    expect(parseCheckpointThreshold("100%")).toBeNull();
    expect(parseCheckpointThreshold("5k")).toBeNull();
    expect(parseCheckpointThreshold("invalid")).toBeNull();

    // Percentage threshold ("65%")
    const pctSrv = await setupServer({ settings: { checkpointThreshold: "65%" } });
    disposers.push(() => pctSrv.harness.lifecycle.dispose());
    const pctCfg = await pctSrv.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_pct", title: "Pct", parentThreadId: null, sourceThreadId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
      }),
    );
    expect(pctCfg.instructions).toContain("target 65% of the auto-compact ceiling");
    expect(pctCfg.instructions).toContain("near 65%");

    // Token-count threshold ("400k")
    const tokSrv = await setupServer({ settings: { checkpointThreshold: "400k" } });
    disposers.push(() => tokSrv.harness.lifecycle.dispose());
    const tokCfg = await tokSrv.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_tok", title: "Tok", parentThreadId: null, sourceThreadId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
      }),
    );
    expect(tokCfg.instructions).toContain("target 400k tokens");
    expect(tokCfg.instructions).toContain("near 400k tokens");
    expect(tokCfg.instructions).not.toContain("85%");
    expect(tokCfg.instructions).not.toContain("480k");

    tokSrv.env.pushEvent("thr_tok", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_tok" },
    } as never);
    await tokSrv.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_tok",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: tokSrv.env.nextSeq - 1,
    });
    const tokWrite = [...tokSrv.env.hostCalls]
      .reverse()
      .find((c) => c.method === "writeSession");
    expect(tokWrite?.input).toMatchObject({
      providerThreadId: "prov_tok",
      session: { checkpointThreshold: "400k" },
    });

    const tokStatus = await tokSrv.harness.behavior.runCli(["status", "thr_tok"]);
    expect(tokStatus.stdout).toContain("cue threshold: 400k");

    // Disabled cues ("off")
    const offSrv = await setupServer({ settings: { checkpointThreshold: "off" } });
    disposers.push(() => offSrv.harness.lifecycle.dispose());
    const offCfg = await offSrv.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_off", title: "Off", parentThreadId: null, sourceThreadId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
      }),
    );
    expect(offCfg.instructions).toContain("freehand_checkpoint({ brief, pinned?, next_step?, force? })");
    expect(offCfg.instructions).not.toContain("target ");
    expect(offCfg.instructions).not.toContain("[meter] cues a checkpoint");
  });

  it("differentiates next_step vs wait-for-user checkpoint staging responses and ranks archived recall hits first", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    const longPadding = "detailed semantic type classifier analysis across vendors ".repeat(40);
    env.pushEvent("thr_qa_cp", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_qa_1" },
    } as never);
    env.pushEvent("thr_qa_cp", {
      scope: { kind: "thread" },
      type: "thread/contextWindowUsage/updated",
      data: {
        providerThreadId: "prov_qa_1",
        contextWindowUsage: {
          usedTokens: 410_000,
          modelContextWindow: 1_048_576,
          estimated: false,
        },
      },
    } as never);
    env.pushEvent("thr_qa_cp", {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/completed",
      data: {
        providerThreadId: "prov_qa_1",
        item: {
          type: "agentMessage",
          id: "m_archived",
          text: `${longPadding}Column grammar parses prefix modifiers and head nouns.${longPadding}`,
        },
      },
    } as never);

    // 1. Omitting next_step tells the agent it may finish its full normal response to the user.
    const yieldRes = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { pinned: "Design semantic classifier", brief: "Completed Q&A round 1." },
      { threadId: "thr_qa_cp", projectId: "proj_1" },
    );
    expect(String(yieldRes)).toContain("Checkpoint #1 staged.");
    expect(String(yieldRes)).toContain("Finish your response to the user normally");
    expect(String(yieldRes)).not.toContain("short status line");

    // Commit CP #1 via idle clear.
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_qa_cp",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      lastAssistantText: "Full design answer for the user.",
    });

    // 2. Post-clear turn: user quotes the archived phrase verbatim (short message -> denser BM25).
    env.pushEvent("thr_qa_cp", {
      scope: { kind: "thread" },
      type: "client/turn/requested",
      data: {
        direction: "outbound",
        requestId: "req_quote",
        initiator: "user",
        senderThreadId: null,
        source: "tell",
        target: { kind: "new-turn" },
        execution: {
          model: "gemini-4-carbon",
          permissionMode: "accept-edits",
          reasoningLevel: "high",
          serviceTier: "default",
          source: "client/turn/requested",
        },
        input: [
          {
            type: "text",
            text: "> Column grammar parses prefix modifiers — wdym?",
            mentions: [],
          },
        ],
        request: { method: "turn/start", params: {} },
      },
    } as never);
    env.pushEvent("thr_qa_cp", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_qa_2" },
    } as never);
    env.pushEvent("thr_qa_cp", {
      scope: { kind: "thread" },
      type: "thread/contextWindowUsage/updated",
      data: {
        providerThreadId: "prov_qa_2",
        contextWindowUsage: {
          usedTokens: 45_000,
          modelContextWindow: 1_048_576,
          estimated: false,
        },
      },
    } as never);

    // Both freehand_recall tool and CLI rank archived assistant reply before current-session quote.
    const recalled = String(
      await harness.behavior.callAgentTool(
        "freehand_recall",
        { query: "Column grammar parses prefix modifiers" },
        { threadId: "thr_qa_cp", projectId: "proj_1" },
      ),
    );
    const archivedIdx = recalled.indexOf("[assistant] Assistant reply");
    const currentIdx = recalled.indexOf("[user] User message (current session)");
    expect(archivedIdx).toBeGreaterThan(-1);
    expect(currentIdx).toBeGreaterThan(archivedIdx);

    const cliRecalled = await harness.behavior.runCli([
      "recall",
      "Column grammar parses prefix modifiers",
      "--thread",
      "thr_qa_cp",
    ]);
    expect(cliRecalled.exitCode).toBe(0);
    expect(cliRecalled.stdout.indexOf("[assistant] Assistant reply")).toBeGreaterThan(-1);
    expect(cliRecalled.stdout.indexOf("[user] User message (current session)")).toBeGreaterThan(
      cliRecalled.stdout.indexOf("[assistant] Assistant reply"),
    );

    // 3. Passing next_step returns the short-status-line auto-continue instruction.
    const autoRes = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Ready for implementation.", next_step: "Implement classifier prototype." },
      { threadId: "thr_qa_cp", projectId: "proj_1" },
    );
    expect(String(autoRes)).toContain("Checkpoint #2 staged with auto-continue.");
    expect(String(autoRes)).toContain("short status line");
  });

  it("carries over checkpoints on fork regardless of UI, copied-event, or thread.created ordering and protects source sessions", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    // Set up thr_src with CP #1 and CP #2.
    await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_src", title: "Source", parentThreadId: null, sourceThreadId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
      }),
    );
    env.pushEvent("thr_src", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_src_1" },
    } as never);
    env.pushEvent("thr_src", {
      scope: { kind: "thread" },
      type: "thread/contextWindowUsage/updated",
      data: {
        providerThreadId: "prov_src_1",
        contextWindowUsage: {
          usedTokens: 180_000,
          modelContextWindow: 1_048_576,
          estimated: false,
        },
      },
    } as never);
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { pinned: "Preserve public API", brief: "CP1: baseline audit complete." },
      { threadId: "thr_src", projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_src", projectId: "proj_1", environmentId: "env_1" }),
      lastAssistantText: "Audit done.",
    });

    env.pushEvent("thr_src", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_src_2" },
    } as never);
    env.pushEvent("thr_src", {
      scope: { kind: "thread" },
      type: "thread/contextWindowUsage/updated",
      data: {
        providerThreadId: "prov_src_2",
        contextWindowUsage: {
          usedTokens: 220_000,
          modelContextWindow: 1_048_576,
          estimated: false,
        },
      },
    } as never);
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "CP2: implementation ready for rollout." },
      { threadId: "thr_src", projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_src", projectId: "proj_1", environmentId: "env_1" }),
      lastAssistantText: "Implementation ready.",
    });

    // 1. UI opens forked thread (getThreadState) BEFORE configure() or thread.created.
    env.sourceThreadIdById.set("thr_fork_ui", "thr_src");
    env.threadStatusById.set("thr_fork_ui", "starting");

    const uiBeforeCfg = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_fork_ui" }),
    );
    expect(uiBeforeCfg.activeMemory).toBe(true);
    expect(uiBeforeCfg.checkpointCount).toBe(2);
    expect(uiBeforeCfg.pinned).toBe("Preserve public API");
    expect(uiBeforeCfg.brief).toBe("CP2: implementation ready for rollout.");
    expect(uiBeforeCfg.checkpoints.map((cp) => cp.cpNumber)).toEqual([1, 2]);
    expect(uiBeforeCfg.sessionToolsState).toBe("pending");

    const uiForkCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: {
          id: "thr_fork_ui",
          title: "(1) Source",
          parentThreadId: null,
          sourceThreadId: "thr_src",
        },
        origin: { kind: "fork", pluginId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
      }),
    );
    expect(uiForkCfg.tools.map((t) => t.name)).toEqual([
      "freehand_checkpoint",
      "freehand_recall",
    ]);
    expect(uiForkCfg.instructions).toContain("Preserve public API");
    expect(uiForkCfg.instructions).toContain("CP2: implementation ready for rollout.");

    env.threadStatusById.set("thr_fork_ui", "idle");
    const uiAfterCfg = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_fork_ui" }),
    );
    expect(uiAfterCfg.sessionToolsState).toBe("attached");

    // Forgetting working memory on the fork must not re-clone from source on later configure() calls.
    await harness.behavior.callRpc("forgetWorkingMemory", { threadId: "thr_fork_ui" });
    const uiAfterForgetCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: {
          id: "thr_fork_ui",
          title: "(1) Source",
          parentThreadId: null,
          sourceThreadId: "thr_src",
        },
        origin: { kind: "fork", pluginId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
      }),
    );
    expect(uiAfterForgetCfg.instructions).not.toContain("CP2: implementation ready for rollout.");
    const uiAfterForget = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_fork_ui" }),
    );
    expect(uiAfterForget.activeMemory).toBe(false);
    expect(uiAfterForget.checkpoints.map((cp) => cp.cpNumber)).toEqual([1, 2]);

    // 2. Copied fork history events arrive via experimental_thread.events BEFORE configure().
    env.sourceThreadIdById.set("thr_fork_ev", "thr_src");
    env.threadStatusById.set("thr_fork_ev", "starting");
    env.hostCalls.length = 0;

    // Simulate BB's copyForkSourceHistory copying source turn/started (with source providerThreadId),
    // historical tool calls, and historical compaction before the fork opens its own session.
    env.pushEvent("thr_fork_ev", {
      scope: { kind: "turn", turnId: "t_hist_1" },
      type: "turn/started",
      data: { providerThreadId: "prov_src_2", turnId: "t_hist_1" },
    } as never);
    for (let i = 1; i <= 5; i++) {
      env.pushEvent("thr_fork_ev", {
        scope: { kind: "turn", turnId: "t_hist_1" },
        type: "item/completed",
        data: {
          item: {
            type: "commandExecution",
            id: `cmd_hist_${i}`,
            command: `echo copied-history-${i}`,
            cwd: "/repo",
            status: "completed",
            exitCode: 0,
            aggregatedOutput: `copied-history-${i}`,
          },
        },
      } as never);
    }
    env.pushEvent("thr_fork_ev", {
      scope: { kind: "thread" },
      type: "thread/compacted",
      data: { providerThreadId: "prov_src_2" },
    } as never);
    // Defensive: historical clear and foreign-owned usage events before fork's own session
    // must not wipe inherited working memory or hijack thr_src's host session.
    env.pushEvent("thr_fork_ev", {
      scope: { kind: "thread" },
      type: "thread/context/cleared",
      data: { providerThreadId: "prov_src_2" },
    } as never);
    env.pushEvent("thr_fork_ev", {
      scope: { kind: "thread" },
      type: "thread/contextWindowUsage/updated",
      data: {
        providerThreadId: "prov_src_2",
        contextWindowUsage: {
          usedTokens: 210_000,
          modelContextWindow: 1_048_576,
          estimated: false,
        },
      },
    } as never);

    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_fork_ev",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
        status: "starting",
        sourceThreadId: "thr_src",
        originKind: "fork",
      }),
      sequence: env.nextSeq - 1,
    });

    // Must NOT steal or overwrite the source thread's host session file.
    expect(
      env.hostCalls.filter(
        (c) =>
          c.method === "writeSession" &&
          (c.input as { providerThreadId?: string }).providerThreadId === "prov_src_2",
      ),
    ).toEqual([]);

    // Still starting without its own session -> must report "pending", not false "unattached".
    const evBeforeCfg = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_fork_ev" }),
    );
    expect(evBeforeCfg.activeMemory).toBe(true);
    expect(evBeforeCfg.checkpointCount).toBe(2);
    expect(evBeforeCfg.brief).toBe("CP2: implementation ready for rollout.");
    expect(evBeforeCfg.sessionToolsState).toBe("pending");

    const evForkCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: {
          id: "thr_fork_ev",
          title: "(2) Source",
          parentThreadId: null,
          sourceThreadId: "thr_src",
        },
        origin: { kind: "fork", pluginId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
      }),
    );
    expect(evForkCfg.instructions).toContain("CP2: implementation ready for rollout.");

    // Copied history is searchable via freehand_recall, but does NOT satisfy the fork's minimum-work floor.
    const recalledHist = String(
      await harness.behavior.callAgentTool(
        "freehand_recall",
        { query: "copied-history-3" },
        { threadId: "thr_fork_ev", projectId: "proj_1" },
      ),
    );
    expect(recalledHist).toContain("copied-history-3");

    const earlyAutoCp = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Too early on fork", next_step: "Loop" },
      { threadId: "thr_fork_ev", projectId: "proj_1" },
    );
    expect(earlyAutoCp).toMatchObject({ isError: true });

    // Once the fork's own provider session starts, writeSession targets the fork's session with CP #2.
    env.pushEvent("thr_fork_ev", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_fork_ev_1" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_fork_ev",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
        status: "idle",
        sourceThreadId: "thr_src",
        originKind: "fork",
      }),
      sequence: env.nextSeq - 1,
    });
    const forkSessionWrite = [...env.hostCalls]
      .reverse()
      .find((c) => c.method === "writeSession");
    expect(forkSessionWrite?.input).toMatchObject({
      providerThreadId: "prov_fork_ev_1",
      session: {
        threadId: "thr_fork_ev",
        checkpointCount: 2,
        compactionGen: 0,
        canCheckpoint: true,
      },
    });

    // 3. Idle fork with copied history must report "pending" (not false "unattached"),
    //    and deleting it before its own session starts must never delete the source session file.
    env.sourceThreadIdById.set("thr_fork_idle_del", "thr_src");
    env.threadStatusById.set("thr_fork_idle_del", "idle");
    env.pushEvent("thr_fork_idle_del", {
      scope: { kind: "turn", turnId: "t_hist_del" },
      type: "turn/started",
      data: { providerThreadId: "prov_src_2", turnId: "t_hist_del" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_fork_idle_del",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
        status: "idle",
        sourceThreadId: "thr_src",
        originKind: "fork",
      }),
      sequence: env.nextSeq - 1,
    });
    const idleForkState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_fork_idle_del" }),
    );
    expect(idleForkState.activeMemory).toBe(true);
    expect(idleForkState.checkpointCount).toBe(2);
    expect(idleForkState.sessionToolsState).toBe("pending");

    env.hostCalls.length = 0;
    await harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({
        id: "thr_fork_idle_del",
        projectId: "proj_1",
        environmentId: "env_1",
        sourceThreadId: "thr_src",
        originKind: "fork",
      }),
    });
    expect(env.hostCalls.filter((c) => c.method === "deleteSession")).toEqual([]);

    // 4. thread.created enables immediate fork-of-a-fork inheritance and advances to CP #3 cleanly.
    env.sourceThreadIdById.set("thr_fork_a", "thr_src");
    env.sourceThreadIdById.set("thr_fork_b", "thr_fork_a");
    await harness.behavior.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({
        id: "thr_fork_a",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
        status: "pending",
        sourceThreadId: "thr_src",
        originKind: "fork",
      }),
    });
    await harness.behavior.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({
        id: "thr_fork_b",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
        status: "pending",
        sourceThreadId: "thr_fork_a",
        originKind: "fork",
      }),
    });

    const forkBCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: {
          id: "thr_fork_b",
          title: "(1) (1) Source",
          parentThreadId: null,
          sourceThreadId: "thr_fork_a",
        },
        origin: { kind: "fork", pluginId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
      }),
    );
    expect(forkBCfg.instructions).toContain("Preserve public API");
    expect(forkBCfg.instructions).toContain("CP2: implementation ready for rollout.");

    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "CP3: diverged branch work." },
      { threadId: "thr_fork_b", projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_fork_b",
        projectId: "proj_1",
        environmentId: "env_1",
        sourceThreadId: "thr_fork_a",
        originKind: "fork",
      }),
      lastAssistantText: "Branch checkpointed.",
    });
    const forkBState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_fork_b" }),
    );
    expect(forkBState.checkpointCount).toBe(3);
    expect(forkBState.checkpoints.map((cp) => cp.cpNumber)).toEqual([1, 2, 3]);

    // 5. Side-chat fork gets full checkpoint + recall tools and inherited memory even if thread.created runs before configure().
    env.sourceThreadIdById.set("thr_side_race", "thr_src");
    await harness.behavior.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({
        id: "thr_side_race",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
        status: "pending",
        sourceThreadId: "thr_src",
        originKind: "fork",
        originPluginId: "side-chat",
      }),
    });
    const sideRaceCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: {
          id: "thr_side_race",
          title: "Side",
          parentThreadId: null,
          sourceThreadId: "thr_src",
        },
        origin: { kind: "fork", pluginId: "side-chat" },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
      }),
    );
    expect(sideRaceCfg.tools.map((t) => t.name)).toEqual([
      "freehand_checkpoint",
      "freehand_recall",
    ]);
    expect(sideRaceCfg.skills).toEqual(["freehand"]);
    expect(sideRaceCfg.instructions).toContain("Preserve public API");
    expect(sideRaceCfg.instructions).toContain("CP2: implementation ready for rollout.");
    expect(sideRaceCfg.instructions).toContain("freehand_checkpoint");
  });

  it("handles review edge cases: concurrent sync+configure, disabled forks, placeholder recovery, post-session clear, turn.failed fork lookup, and shared-session deletion", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    // Source thread with CP #1.
    await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_src2", title: "Source 2", parentThreadId: null, sourceThreadId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
      }),
    );
    env.pushEvent("thr_src2", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_src2_1" },
    } as never);
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { pinned: "Keep invariants", brief: "CP1 brief on src2." },
      { threadId: "thr_src2", projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_src2", projectId: "proj_1", environmentId: "env_1" }),
      lastAssistantText: "Done.",
    });

    // 1. Concurrent configure() during await listThreadEventsAfter() must NOT be clobbered
    //    (preserves last_model and live session state).
    env.sourceThreadIdById.set("thr_fork_conc", "thr_src2");
    env.pushEvent("thr_fork_conc", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_fork_conc" },
    } as never);
    let firedConcurrentConfigure = false;
    env.onEventsList = async (tid) => {
      if (tid === "thr_fork_conc" && !firedConcurrentConfigure) {
        firedConcurrentConfigure = true;
        await harness.behavior.resolveAgentConfiguration(
          makePluginAgentConfigurationContext({
            thread: {
              id: "thr_fork_conc",
              title: "Fork conc",
              parentThreadId: null,
              sourceThreadId: "thr_src2",
            },
            origin: { kind: "fork", pluginId: null },
            provider: { id: "antigravity-plus", model: "gemini-4-neon" },
          }),
        );
      }
    };
    env.hostCalls.length = 0;
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_fork_conc",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
        sourceThreadId: "thr_src2",
        originKind: "fork",
      }),
      sequence: env.nextSeq - 1,
    });
    env.onEventsList = undefined;

    const concWrite = [...env.hostCalls]
      .reverse()
      .find(
        (c) =>
          c.method === "writeSession" &&
          (c.input as { providerThreadId?: string }).providerThreadId === "prov_fork_conc",
      );
    expect(concWrite?.input).toMatchObject({
      providerThreadId: "prov_fork_conc",
      session: { model: "gemini-4-neon", checkpointCount: 1, canCheckpoint: true },
    });

    // Post-session manual clear on the fork wipes active memory and must NOT resurrect on configure().
    env.pushEvent("thr_fork_conc", {
      scope: { kind: "thread" },
      type: "thread/context/cleared",
      data: { providerThreadId: "prov_fork_conc" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_fork_conc",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
        sourceThreadId: "thr_src2",
        originKind: "fork",
      }),
      sequence: env.nextSeq - 1,
    });
    const afterManualClearCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: {
          id: "thr_fork_conc",
          title: "Fork conc",
          parentThreadId: null,
          sourceThreadId: "thr_src2",
        },
        origin: { kind: "fork", pluginId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
      }),
    );
    expect(afterManualClearCfg.instructions).not.toContain("CP1 brief on src2.");

    // 2. Disabled fork (pluginMetadata.enabled === false) persists enabled=0 across thread.created + configure(),
    //    blocks host session writes, and skips turn.failed overflow recovery.
    env.sourceThreadIdById.set("thr_fork_disabled", "thr_src2");
    env.pluginMetadataByThread.set("thr_fork_disabled", { enabled: false });
    await harness.behavior.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({
        id: "thr_fork_disabled",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
        status: "pending",
        sourceThreadId: "thr_src2",
        originKind: "fork",
      }),
    });
    const disabledCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: {
          id: "thr_fork_disabled",
          title: "Disabled fork",
          parentThreadId: null,
          sourceThreadId: "thr_src2",
        },
        origin: { kind: "fork", pluginId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
        pluginMetadata: { enabled: false },
      }),
    );
    expect(disabledCfg.tools).toEqual([]);

    env.hostCalls.length = 0;
    env.pushEvent("thr_fork_disabled", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_fork_disabled" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_fork_disabled",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
        sourceThreadId: "thr_src2",
        originKind: "fork",
      }),
      sequence: env.nextSeq - 1,
    });
    expect(
      env.hostCalls.filter(
        (c) =>
          c.method === "writeSession" &&
          (c.input as { providerThreadId?: string }).providerThreadId === "prov_fork_disabled",
      ),
    ).toEqual([]);

    env.callOrder.length = 0;
    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({
        threadId: "thr_fork_disabled",
        requestId: "req_disabled",
        errorInfo: { category: "context-window-exceeded", message: "too long" } as never,
      }),
    );
    expect(env.callOrder).not.toContain("clearContext:thr_fork_disabled");

    // 3. Transient threads.get failure + freehand_recall preserves "unknown" placeholder sentinel
    //    so a subsequent configure() still recovers carried-over checkpoints.
    env.sourceThreadIdById.set("thr_fork_placeholder", "thr_src2");
    env.failThreadGetIds.add("thr_fork_placeholder");
    await harness.behavior.callAgentTool(
      "freehand_recall",
      { query: "checkpoint" },
      { threadId: "thr_fork_placeholder", projectId: "proj_1" },
    );
    env.failThreadGetIds.delete("thr_fork_placeholder");

    const recoveredCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: {
          id: "thr_fork_placeholder",
          title: "Recovered fork",
          parentThreadId: null,
          sourceThreadId: "thr_src2",
        },
        origin: { kind: "fork", pluginId: null },
        provider: { id: "antigravity-plus", model: "gemini-4-neon" },
      }),
    );
    expect(recoveredCfg.instructions).toContain("Keep invariants");
    expect(recoveredCfg.instructions).toContain("CP1 brief on src2.");

    // 4. Same-batch copied + live events: copied history is ignored while live events after
    //    thread/identity count toward toolCallsSinceClear.
    env.sourceThreadIdById.set("thr_fork_batch", "thr_src2");
    env.pushEvent("thr_fork_batch", {
      scope: { kind: "turn", turnId: "t_c1" },
      type: "turn/started",
      data: { providerThreadId: "prov_src2_1", turnId: "t_c1" },
    } as never);
    env.pushEvent("thr_fork_batch", {
      scope: { kind: "thread" },
      type: "thread/context/cleared",
      data: { providerThreadId: "prov_src2_1" },
    } as never);
    env.pushEvent("thr_fork_batch", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_fork_batch" },
    } as never);
    for (let i = 1; i <= 4; i++) {
      env.pushEvent("thr_fork_batch", {
        scope: { kind: "turn", turnId: "t_live_1" },
        type: "item/completed",
        data: {
          item: {
            type: "commandExecution",
            id: `cmd_live_${i}`,
            command: `echo live-${i}`,
            cwd: "/repo",
            status: "completed",
            exitCode: 0,
            aggregatedOutput: `live-${i}`,
          },
        },
      } as never);
    }
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_fork_batch",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
        sourceThreadId: "thr_src2",
        originKind: "fork",
      }),
      sequence: env.nextSeq - 1,
    });
    const batchState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_fork_batch" }),
    );
    expect(batchState.activeMemory).toBe(true);
    expect(batchState.brief).toBe("CP1 brief on src2.");
    // 4 live tool calls after thread/identity satisfy the minimum-work floor for next_step.
    const batchCp = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "CP2 after live work", next_step: "Continue" },
      { threadId: "thr_fork_batch", projectId: "proj_1" },
    );
    expect(String(batchCp)).toContain("Checkpoint #2 staged with auto-continue.");

    // 5. turn.failed on an unseen fork fetches sourceThreadId and recovers as CP #2 (preserving CP #1).
    env.sourceThreadIdById.set("thr_fork_overflow", "thr_src2");
    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({
        threadId: "thr_fork_overflow",
        requestId: "req_ovf",
        errorInfo: { category: "context-window-exceeded", message: "overflow" } as never,
      }),
    );
    const ovfState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_fork_overflow" }),
    );
    expect(ovfState.checkpointCount).toBe(2);
    expect(ovfState.checkpoints.map((cp) => cp.cpNumber)).toEqual([1, 2]);
    expect(ovfState.pinned).toBe("Keep invariants");

    // 6. thread.deleted stillShared guard: when two threads share a root_provider_thread_id,
    //    deleting the first must NOT delete the host session; deleting the last DOES.
    for (const tid of ["thr_shared_a", "thr_shared_b"]) {
      env.pushEvent(tid, {
        scope: { kind: "thread" },
        type: "thread/identity",
        data: { providerThreadId: "prov_shared_1" },
      } as never);
      await harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: makeThreadResponse({
          id: tid,
          projectId: "proj_1",
          environmentId: "env_1",
          providerId: "antigravity-plus",
        }),
        sequence: env.nextSeq - 1,
      });
    }
    env.hostCalls.length = 0;
    await harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "thr_shared_a", projectId: "proj_1", environmentId: "env_1" }),
    });
    expect(env.hostCalls.filter((c) => c.method === "deleteSession")).toEqual([]);

    await harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "thr_shared_b", projectId: "proj_1", environmentId: "env_1" }),
    });
    expect(env.hostCalls.filter((c) => c.method === "deleteSession")).toMatchObject([
      { method: "deleteSession", input: { providerThreadId: "prov_shared_1" }, hostId: "host_1" },
    ]);
  });

  it("clears stale pending_checkpoint immediately on compaction, manual clear, or post-stage steer and syncs meter alerts", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    const dispatchHook = harness.inspection.registrations.hooks["message.dispatch"]!;

    // 1. thread/compacted clears pending_checkpoint immediately and unblocks message.dispatch.
    env.pushEvent("thr_cmp", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_cmp" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_cmp",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: env.nextSeq - 1,
    });
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Staged before compaction" },
      { threadId: "thr_cmp", projectId: "proj_1" },
    );
    expect(
      await dispatchHook(
        makeMessageDispatchHookContext({
          thread: makeThreadResponse({ id: "thr_cmp", projectId: "proj_1" }),
        }),
      ),
    ).toMatchObject({ action: "wait" });

    env.pushEvent("thr_cmp", {
      scope: { kind: "thread" },
      type: "thread/compacted",
      data: { providerThreadId: "prov_cmp" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_cmp",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: env.nextSeq - 1,
    });
    const cmpState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_cmp" }),
    );
    expect(cmpState.pendingCheckpoint).toBe(false);
    expect(cmpState.lastCheckpointError).toContain("auto-compaction");
    expect(
      await dispatchHook(
        makeMessageDispatchHookContext({
          thread: makeThreadResponse({ id: "thr_cmp", projectId: "proj_1" }),
        }),
      ),
    ).toEqual({ action: "proceed" });

    // 2. Post-stage turn/input/accepted cancels pending_checkpoint right away and publishes supersededAtSeq.
    env.pushEvent("thr_steer_live", {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_steer_live" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_steer_live",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: env.nextSeq - 1,
    });
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Staged before queued steer" },
      { threadId: "thr_steer_live", projectId: "proj_1" },
    );
    const steerEv = env.pushEvent("thr_steer_live", {
      scope: { kind: "turn", turnId: "t1" },
      type: "turn/input/accepted",
      data: { clientRequestId: "creq_queued_1", providerThreadId: "prov_steer_live" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_steer_live",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: steerEv.seq,
    });
    const steerState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_steer_live" }),
    );
    expect(steerState.pendingCheckpoint).toBe(false);
    expect(steerState.lastCheckpointError).toContain("follow-up message");
    const steerWrite = [...env.hostCalls]
      .reverse()
      .find(
        (c) =>
          c.method === "writeSession" &&
          (c.input as { providerThreadId?: string }).providerThreadId === "prov_steer_live",
      );
    expect(steerWrite?.input).toMatchObject({
      providerThreadId: "prov_steer_live",
      session: { stagedAtSeq: null, supersededAtSeq: steerEv.seq },
    });

    // Re-staging clears supersededAtSeq in the host session snapshot.
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Re-staged after absorbing steer" },
      { threadId: "thr_steer_live", projectId: "proj_1" },
    );
    const restagedWrite = [...env.hostCalls]
      .reverse()
      .find(
        (c) =>
          c.method === "writeSession" &&
          (c.input as { providerThreadId?: string }).providerThreadId === "prov_steer_live",
      );
    expect(restagedWrite?.input).toMatchObject({
      providerThreadId: "prov_steer_live",
      session: { stagedAtSeq: null, supersededAtSeq: null },
    });

    // 3. Post-stage non-checkpoint command completion (turn-hold wakeup) publishes stagedAtSeq reminder,
    //    whereas freehand_checkpoint's own toolCall completion does not.
    const ownComplete = env.pushEvent("thr_steer_live", {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/completed",
      data: {
        providerThreadId: "prov_steer_live",
        item: { type: "toolCall", id: "tc_cp", server: "bb", tool: "freehand_checkpoint", status: "completed" },
      },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_steer_live",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: ownComplete.seq,
    });
    const afterOwnWrite = [...env.hostCalls]
      .reverse()
      .find(
        (c) =>
          c.method === "writeSession" &&
          (c.input as { providerThreadId?: string }).providerThreadId === "prov_steer_live",
      );
    expect(afterOwnWrite?.input).toMatchObject({
      session: { stagedAtSeq: null },
    });

    const bgDone = env.pushEvent("thr_steer_live", {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/completed",
      data: {
        providerThreadId: "prov_steer_live",
        item: { type: "commandExecution", id: "cmd_bg", command: "cargo test", status: "completed" },
      },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_steer_live",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: bgDone.seq,
    });
    const wakeupWrite = [...env.hostCalls]
      .reverse()
      .find(
        (c) =>
          c.method === "writeSession" &&
          (c.input as { providerThreadId?: string }).providerThreadId === "prov_steer_live",
      );
    expect(wakeupWrite?.input).toMatchObject({
      providerThreadId: "prov_steer_live",
      session: { stagedAtSeq: bgDone.seq, supersededAtSeq: null },
    });

    // 4. Manual thread/context/cleared while staged clears pending_checkpoint and unblocks dispatch.
    env.pushEvent("thr_steer_live", {
      scope: { kind: "thread" },
      type: "thread/context/cleared",
      data: { providerThreadId: "prov_steer_live" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_steer_live",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: env.nextSeq - 1,
    });
    const clearedState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_steer_live" }),
    );
    expect(clearedState.pendingCheckpoint).toBe(false);
    expect(
      await dispatchHook(
        makeMessageDispatchHookContext({
          thread: makeThreadResponse({ id: "thr_steer_live", projectId: "proj_1" }),
        }),
      ),
    ).toEqual({ action: "proceed" });
  });

  it("warns in freehand_checkpoint when unaccepted turn requests or open commands exist in the active turn", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    // Clean turn has no extra notes.
    env.pushEvent("thr_clean", {
      scope: { kind: "turn", turnId: "t1" },
      type: "turn/started",
      data: { providerThreadId: "prov_clean" },
    } as never);
    const cleanOut = await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Clean stage" },
      { threadId: "thr_clean", projectId: "proj_1" },
    );
    expect(String(cleanOut)).not.toContain("Note:");

    // Active turn with 2 unaccepted mid-turn requests + 1 still-running command across >100 intervening events.
    const tid = "thr_blockers";
    env.pushEvent(tid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "turn/started",
      data: { providerThreadId: "prov_blk" },
    } as never);
    env.pushEvent(tid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "turn/input/accepted",
      data: { clientRequestId: "creq_initial", providerThreadId: "prov_blk" },
    } as never);
    env.pushEvent(tid, {
      scope: { kind: "thread" },
      type: "client/turn/requested",
      data: { requestId: "creq_child_1", initiator: "system", input: [] },
    } as never);
    env.pushEvent(tid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/started",
      data: {
        providerThreadId: "prov_blk",
        item: { type: "commandExecution", id: "cmd_open", command: "cargo test --workspace", status: "inProgress" },
      },
    } as never);
    env.pushEvent(tid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/started",
      data: {
        providerThreadId: "prov_blk",
        item: { type: "commandExecution", id: "cmd_done", command: "git status", status: "inProgress" },
      },
    } as never);
    env.pushEvent(tid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/completed",
      data: {
        providerThreadId: "prov_blk",
        item: { type: "commandExecution", id: "cmd_done", command: "git status", status: "completed" },
      },
    } as never);
    for (let i = 0; i < 120; i++) {
      env.pushEvent(tid, {
        scope: { kind: "turn", turnId: "t1" },
        type: "item/completed",
        data: {
          providerThreadId: "prov_blk",
          item: { type: "agentMessage", id: `msg_${i}`, text: "step" },
        },
      } as never);
    }
    env.pushEvent(tid, {
      scope: { kind: "thread" },
      type: "client/turn/requested",
      data: { requestId: "creq_tell_2", initiator: "agent", input: [] },
    } as never);

    const out = String(
      await harness.behavior.callAgentTool(
        "freehand_checkpoint",
        { brief: "Staged with active blockers" },
        { threadId: tid, projectId: "proj_1" },
      ),
    );
    expect(out).toContain("Checkpoint #1 staged.");
    expect(out).toContain("2 queued message(s) are already waiting in this turn");
    expect(out).toContain("1 background command(s) are still running (cargo test --workspace)");
    expect(out).not.toContain("git status");
  });

  it("handles rejected turns, long >500-item turns, subagent filtering, draft preservation, fork compaction, and alert cleanup across all exit paths", async () => {
    const { harness, env } = await setupServer();
    disposers.push(() => harness.lifecycle.dispose());

    const lastWriteFor = (providerThreadId: string) =>
      [...env.hostCalls]
        .reverse()
        .find(
          (c) =>
            c.method === "writeSession" &&
            (c.input as { providerThreadId?: string }).providerThreadId === providerThreadId,
        );

    // 1. client/turn/rejected settles a requested turn; >500 item events do not falsely flag completed commands as open,
    //    subagent open commands are ignored, and a recent open top-level command is still caught.
    const longTid = "thr_long_turn";
    env.pushEvent(longTid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "turn/started",
      data: { providerThreadId: "prov_long" },
    } as never);
    env.pushEvent(longTid, {
      scope: { kind: "thread" },
      type: "client/turn/requested",
      data: { requestId: "creq_rej_1", initiator: "agent", input: [] },
    } as never);
    env.pushEvent(longTid, {
      scope: { kind: "thread" },
      type: "client/turn/rejected",
      data: { requestId: "creq_rej_1", reason: "active-turn-not-steerable", message: "rejected" },
    } as never);
    env.pushEvent(longTid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/started",
      data: {
        providerThreadId: "prov_long",
        item: { type: "commandExecution", id: "cmd_early_sync", command: "npm run lint", status: "inProgress" },
      },
    } as never);
    for (let i = 0; i < 300; i++) {
      env.pushEvent(longTid, {
        scope: { kind: "turn", turnId: "t1" },
        type: "item/started",
        data: {
          providerThreadId: "prov_long",
          item: { type: "toolCall", id: `tc_${i}`, server: "bb", tool: "read_file", status: "inProgress" },
        },
      } as never);
      env.pushEvent(longTid, {
        scope: { kind: "turn", turnId: "t1" },
        type: "item/completed",
        data: {
          providerThreadId: "prov_long",
          item: { type: "toolCall", id: `tc_${i}`, server: "bb", tool: "read_file", status: "completed" },
        },
      } as never);
    }
    env.pushEvent(longTid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/completed",
      data: {
        providerThreadId: "prov_long",
        item: { type: "commandExecution", id: "cmd_early_sync", command: "npm run lint", status: "completed" },
      },
    } as never);
    env.pushEvent(longTid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/started",
      data: {
        providerThreadId: "prov_long",
        item: {
          type: "commandExecution",
          id: "cmd_subagent",
          parentToolCallId: "sub_1",
          command: "sleep 60",
          status: "inProgress",
        },
      },
    } as never);
    env.pushEvent(longTid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/started",
      data: {
        providerThreadId: "prov_long",
        item: { type: "commandExecution", id: "cmd_late_bg", command: "cargo build --release", status: "inProgress" },
      },
    } as never);

    const longOut = String(
      await harness.behavior.callAgentTool(
        "freehand_checkpoint",
        { brief: "Long turn stage" },
        { threadId: longTid, projectId: "proj_1" },
      ),
    );
    expect(longOut).not.toContain("queued message(s)");
    expect(longOut).not.toContain("npm run lint");
    expect(longOut).not.toContain("sleep 60");
    expect(longOut).toContain("1 background command(s) are still running (cargo build --release)");

    // 2. Foreign-session turn/input/accepted & subagent item/completed do not cancel/trigger parent alerts;
    //    repeated top-level post-stage item/completed only bumps stagedAtSeq once (deduped).
    env.pushEvent(longTid, {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_long" },
    } as never);
    env.pushEvent(longTid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "turn/input/accepted",
      data: { clientRequestId: "creq_sub", providerThreadId: "prov_foreign_subagent" },
    } as never);
    env.pushEvent(longTid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/completed",
      data: {
        providerThreadId: "prov_long",
        item: {
          type: "commandExecution",
          id: "cmd_subagent",
          parentToolCallId: "sub_1",
          command: "sleep 60",
          status: "completed",
        },
      },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: longTid,
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: env.nextSeq - 1,
    });
    const stillStaged = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: longTid }),
    );
    expect(stillStaged.pendingCheckpoint).toBe(true);
    expect(lastWriteFor("prov_long")?.input).toMatchObject({
      session: { stagedAtSeq: null, supersededAtSeq: null },
    });

    const firstWake = env.pushEvent(longTid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/completed",
      data: {
        providerThreadId: "prov_long",
        item: { type: "commandExecution", id: "cmd_late_bg", command: "cargo build --release", status: "completed" },
      },
    } as never);
    const secondWake = env.pushEvent(longTid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "item/completed",
      data: {
        providerThreadId: "prov_long",
        item: { type: "fileChange", id: "fc_after", changes: [] },
      },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: longTid,
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: secondWake.seq,
    });
    expect(lastWriteFor("prov_long")?.input).toMatchObject({
      session: { stagedAtSeq: firstWake.seq, supersededAtSeq: null },
    });

    // forgetWorkingMemory clears stagedAtSeq on host disk as well.
    await harness.behavior.callRpc("forgetWorkingMemory", { threadId: longTid });
    expect(lastWriteFor("prov_long")?.input).toMatchObject({
      session: { stagedAtSeq: null, supersededAtSeq: null },
    });

    // 3. Post-stage steer -> experimental_thread.settled (failed) clears supersededAtSeq on host disk;
    //    draft_brief is preserved across steer/compaction and used by overflow recovery.
    const failTid = "thr_steer_fail";
    env.pushEvent(failTid, {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_sfail" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: failTid,
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: env.nextSeq - 1,
    });
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Preserved draft before steer" },
      { threadId: failTid, projectId: "proj_1" },
    );
    const sEv = env.pushEvent(failTid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "turn/input/accepted",
      data: { clientRequestId: "creq_sfail", providerThreadId: "prov_sfail" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: failTid,
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: sEv.seq,
    });
    expect(lastWriteFor("prov_sfail")?.input).toMatchObject({
      session: { supersededAtSeq: sEv.seq },
    });

    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: failTid, projectId: "proj_1", environmentId: "env_1", status: "error" }),
      error: "boom",
    });
    expect(lastWriteFor("prov_sfail")?.input).toMatchObject({
      session: { supersededAtSeq: null, stagedAtSeq: null },
    });

    // Overflow recovery after steer still finds the preserved draft_brief and clears alerts.
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Draft kept across steer for recovery" },
      { threadId: failTid, projectId: "proj_1" },
    );
    const sEv2 = env.pushEvent(failTid, {
      scope: { kind: "turn", turnId: "t2" },
      type: "turn/input/accepted",
      data: { clientRequestId: "creq_sfail_2", providerThreadId: "prov_sfail" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: failTid,
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: sEv2.seq,
    });
    expect(lastWriteFor("prov_sfail")?.input).toMatchObject({
      session: { supersededAtSeq: sEv2.seq },
    });
    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({
        threadId: failTid,
        requestId: "creq_ovf",
        errorInfo: { category: "context-window-exceeded", message: "overflow" } as never,
      }),
    );
    const recovered = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: failTid }),
    );
    expect(recovered.brief).toContain("Draft kept across steer for recovery");
    expect(lastWriteFor("prov_sfail")?.input).toMatchObject({
      session: { supersededAtSeq: null, stagedAtSeq: null },
    });

    // 4. thread.idle after post-stage steer (without re-staging) clears supersededAtSeq on host disk.
    const idleTid = "thr_steer_idle";
    env.pushEvent(idleTid, {
      scope: { kind: "thread" },
      type: "thread/identity",
      data: { providerThreadId: "prov_sidle" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: idleTid,
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: env.nextSeq - 1,
    });
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Staged before idle" },
      { threadId: idleTid, projectId: "proj_1" },
    );
    const sIdleEv = env.pushEvent(idleTid, {
      scope: { kind: "turn", turnId: "t1" },
      type: "turn/input/accepted",
      data: { clientRequestId: "creq_sidle", providerThreadId: "prov_sidle" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: idleTid,
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
      }),
      sequence: sIdleEv.seq,
    });
    expect(lastWriteFor("prov_sidle")?.input).toMatchObject({
      session: { supersededAtSeq: sIdleEv.seq },
    });
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: idleTid, projectId: "proj_1", environmentId: "env_1" }),
      lastAssistantText: "Done without re-staging",
    });
    expect(lastWriteFor("prov_sidle")?.input).toMatchObject({
      session: { supersededAtSeq: null, stagedAtSeq: null },
    });

    // 5. Fork thread that stages before binding rootProviderThreadId still cancels on live thread/compacted.
    env.sourceThreadIdById.set("thr_fork_cmp", "thr_src_noop");
    await harness.behavior.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({
        id: "thr_fork_cmp",
        projectId: "proj_1",
        providerId: "antigravity-plus",
        sourceThreadId: "thr_src_noop",
      }),
    });
    await harness.behavior.callAgentTool(
      "freehand_checkpoint",
      { brief: "Fork staged before identity" },
      { threadId: "thr_fork_cmp", projectId: "proj_1" },
    );
    env.pushEvent("thr_fork_cmp", {
      scope: { kind: "thread" },
      type: "thread/compacted",
      data: { providerThreadId: "prov_fork_cmp" },
    } as never);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: makeThreadResponse({
        id: "thr_fork_cmp",
        projectId: "proj_1",
        environmentId: "env_1",
        providerId: "antigravity-plus",
        sourceThreadId: "thr_src_noop",
      }),
      sequence: env.nextSeq - 1,
    });
    const forkCmpState = threadInspectorStateSchema.parse(
      await harness.behavior.callRpc("getThreadState", { threadId: "thr_fork_cmp" }),
    );
    expect(forkCmpState.pendingCheckpoint).toBe(false);
    expect(forkCmpState.lastCheckpointError).toContain("auto-compaction");
  });
});
