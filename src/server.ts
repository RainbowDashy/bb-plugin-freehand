import {
  PluginCliError,
  cliCommand,
  defineCli,
  experimental_BbHttpError,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import {
  DEFAULT_CHECKPOINT_THRESHOLD,
  appRpcContract,
  computeCachePercent,
  computeEffectiveCeilingTokens,
  formatCompactTokens,
  formatContextSummary,
  formatMeterLine,
  hostContract,
  parseCheckpointThreshold,
  type CheckpointSummary,
  type SessionSnapshot,
  type SessionToolsState,
  type ThreadInspectorState,
} from "./contract.js";
import {
  buildConfiguredInstructions,
  compileMechanicalFooter,
  type CarriedBackgroundCommand,
} from "./footer.js";
import {
  FREEHAND_MIGRATIONS,
  RECALL_MAX_CHARS,
  indexThreadEvents,
  runRecallQuery,
  type CheckpointRow,
  type ThreadEventRow,
} from "./recall.js";

type ThreadSendArgs = Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0];
type ThreadDto = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
type QueuedMessageList = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["queuedMessages"]["list"]>
>;
type QueuedMessageEntry = QueuedMessageList[number];

const SMALL_MODEL_RE = /(?:^|[^a-z0-9])(haiku|flash|luna|mini)(?:$|[^a-z0-9]|_)/i;
const MIN_AUTO_CONTINUE_TOKENS = 20_000;
const MIN_AUTO_CONTINUE_TOOL_CALLS = 4;
const CACHE_TTL_MS = 30_000;
const MAX_RECENT_COMMANDS = 256;

function isBackgroundAgentTaskType(taskType: string): boolean {
  return (
    taskType === "local_agent" ||
    taskType === "local_subagent" ||
    taskType === "agent" ||
    taskType === "subagent"
  );
}

const WARM_CHECKPOINT_PROMPT = [
  "The user requested a FreeHand working-memory checkpoint now.",
  "Call `freehand_checkpoint` with a concise `brief` (current state, key decisions, exact paths and symbols, dead ends to avoid) and `pinned` (durable goal and user constraints if unset or changed).",
  "Omit `next_step` so the session resets and waits for the user, then reply with a one-line status update.",
].join(" ");

export const freehandCheckpointParams = z.object({
  brief: z
    .string()
    .min(1)
    .max(10_000)
    .describe("State, paths, dead ends"),
  pinned: z
    .string()
    .max(2_000)
    .optional()
    .describe("Goal & rules"),
  next_step: z
    .string()
    .max(2_000)
    .optional()
    .describe("Auto-run prompt; omit to wait"),
  force: z
    .boolean()
    .optional()
    .describe("Abort subagents"),
});

export const freehandRecallParams = z.object({
  query: z
    .string()
    .min(1)
    .max(500)
    .describe("#seq, #A..B, checkpoint[:K], mode:touched|diff, /re/, FTS"),
  offset: z
    .number()
    .int()
    .min(0)
    .optional(),
});

interface ThreadStateRow {
  thread_id: string;
  project_id: string;
  host_id: string | null;
  provider_id: string | null;
  source_thread_id: string | null;
  root_provider_thread_id: string | null;
  enabled: number;
  active_memory: number;
  pinned: string | null;
  brief: string | null;
  mechanical_footer: string | null;
  checkpoint_count: number;
  applied_at_clear_seq: number;
  auto_continue_chain: number;
  overflow_recovered_since_idle: number;
  warm_checkpoint_requested: number;
  pending_checkpoint: number;
  staged_pinned: string | null;
  staged_brief: string | null;
  staged_next_step: string | null;
  staged_paused_next_step: string | null;
  staged_at_seq: number | null;
  staged_force: number;
  last_session_boundary_seq: number;
  bg_backfilled: number;
  last_checkpoint_error: string | null;
  draft_pinned: string | null;
  draft_brief: string | null;
  draft_at_seq: number | null;
  last_indexed_seq: number;
  last_used_tokens: number;
  last_cached_tokens: number;
  has_context_window_usage: number;
  context_window_tokens: number | null;
  auto_compact_tokens: number | null;
  compaction_gen: number;
  turn_started_at_ms: number;
  last_model: string | null;
  last_error_category: string | null;
  tool_calls_since_clear: number;
  configured_tools: number;
  updated_at_ms: number;
}

interface FreehandSettings {
  enabledByDefault: boolean;
  passiveMeterHooks: boolean;
  meterStepInterval: number;
  checkpointThreshold: string;
  maxAutoCheckpoints: number;
  allowSmallModels: boolean;
}

function createKeyedMutex() {
  const tails = new Map<string, Promise<void>>();
  return async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    tails.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(key) === chained) {
        tails.delete(key);
      }
    }
  };
}

interface BgTaskRow {
  thread_id: string;
  item_id: string;
  opened_seq: number;
  task_type: string;
  description: string;
  parent_tool_call_id: string | null;
  command: string | null;
  output_file: string | null;
  settled: number;
}

function clearStagedCheckpoint(
  db: Database.Database,
  threadId: string,
  checkpointError?: string | null,
): void {
  if (checkpointError !== undefined) {
    db.prepare(
      `UPDATE thread_state
       SET pending_checkpoint = 0,
           warm_checkpoint_requested = 0,
           staged_force = 0,
           staged_pinned = NULL,
           staged_brief = NULL,
           staged_next_step = NULL,
           staged_paused_next_step = NULL,
           staged_at_seq = NULL,
           last_checkpoint_error = ?,
           updated_at_ms = ?
       WHERE thread_id = ?`,
    ).run(checkpointError, Date.now(), threadId);
    return;
  }
  db.prepare(
    `UPDATE thread_state
     SET pending_checkpoint = 0,
         warm_checkpoint_requested = 0,
         staged_force = 0,
         staged_pinned = NULL,
         staged_brief = NULL,
         staged_next_step = NULL,
         staged_paused_next_step = NULL,
         staged_at_seq = NULL,
         updated_at_ms = ?
     WHERE thread_id = ?`,
  ).run(Date.now(), threadId);
}

async function listThreadEventsAfter(
  bb: BbPluginApi,
  threadId: string,
  afterSeq: number,
): Promise<ThreadEventRow[]> {
  const events: ThreadEventRow[] = [];
  let cursor = afterSeq;
  while (true) {
    const page = await bb.sdk.threads.events.list({
      threadId,
      afterSeq: cursor,
      order: "asc",
      limit: 100,
    });
    if (page.length === 0) break;
    events.push(...page);
    const lastSeq = page[page.length - 1]!.seq;
    if (lastSeq <= cursor) break;
    cursor = lastSeq;
    if (page.length < 100) break;
  }
  return events;
}

function getThreadState(db: Database.Database, threadId: string): ThreadStateRow | undefined {
  return db
    .prepare(`SELECT * FROM thread_state WHERE thread_id = ?`)
    .get(threadId) as ThreadStateRow | undefined;
}

function listCheckpoints(db: Database.Database, threadId: string): CheckpointSummary[] {
  const rows = db
    .prepare(`SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY cp_number ASC`)
    .all(threadId) as CheckpointRow[];
  return rows.map((row) => ({
    cpNumber: row.cp_number,
    createdAtMs: row.created_at_ms,
    stagedAtSeq: row.staged_at_seq,
    clearSeq: row.clear_seq,
    tokensBefore: row.tokens_before,
    pinned: row.pinned,
    brief: row.brief,
    mechanicalFooter: row.mechanical_footer,
    nextStep: row.next_step,
    triggerKind: row.trigger_kind,
  }));
}

function isSendablePermissionMode(
  mode: string,
): mode is NonNullable<ThreadSendArgs["permissionMode"]> {
  return (
    mode === "accept-edits" ||
    mode === "auto" ||
    mode === "full" ||
    mode === "workspace-write"
  );
}

function hasParentToolCallId(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    "parentToolCallId" in data &&
    (data as { parentToolCallId?: unknown }).parentToolCallId != null
  );
}

export default async function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [...FREEHAND_MIGRATIONS]);

  const settings = bb.settings.define({
    enabledByDefault: {
      type: "boolean",
      label: "Enable by default",
      default: true,
    },
    passiveMeterHooks: {
      type: "boolean",
      label: "Passive mid-turn meter hooks",
      default: true,
    },
    meterStepInterval: {
      type: "number",
      label: "Meter step interval",
      experimental_schema: z.number().int().min(1).max(50),
      default: 5,
    },
    checkpointThreshold: {
      type: "string",
      label: "Checkpoint cue threshold",
      description: 'Token target ("400k"), percentage of auto-compact ceiling ("65%"), or "off".',
      experimental_schema: z
        .string()
        .refine(
          (val) => parseCheckpointThreshold(val) !== null,
          'Use a token count like "400k" (10k-10M), a percentage like "65%" (10%-95%), or "off".',
        ),
      default: DEFAULT_CHECKPOINT_THRESHOLD,
    },
    maxAutoCheckpoints: {
      type: "number",
      label: "Max unattended auto-checkpoints",
      experimental_schema: z.number().int().min(0).max(10),
      default: 3,
    },
    allowSmallModels: {
      type: "boolean",
      label: "Allow checkpointing on small models",
      default: false,
    },
  });

  let currentSettings: FreehandSettings = await settings.get();
  let isBlackholeRunning = false;

  const hostClient = bb.hosts.experimental_client({ contract: hostContract });
  const withThreadLock = createKeyedMutex();
  const envCache = new Map<
    string,
    { path: string | null; hostId: string | null; expiresAtMs: number }
  >();
  type ScannedEnvProfileDirs = {
    gemini: string[];
    claude: string[];
    codex: string[];
    pi: string[];
    omp: string[];
    expiresAtMs: number;
  };
  let envProfileDirsCache: ScannedEnvProfileDirs | null = null;
  let envProfileDirsInflight: Promise<ScannedEnvProfileDirs> | null = null;
  let envProfileScanGen = 0;
  const recentCommandsByItemId = new Map<string, string>();
  const supersededAtSeqByThread = new Map<string, number>();
  const stagedReminderAtSeqByThread = new Map<string, number>();
  const sdkUnsubscribers: Array<() => void> = [];

  function rememberRecentCommand(itemId: string, command: string): void {
    const key = itemId.trim();
    const cmd = command.trim();
    if (!key || !cmd) return;
    if (recentCommandsByItemId.has(key)) {
      recentCommandsByItemId.delete(key);
    } else if (recentCommandsByItemId.size >= MAX_RECENT_COMMANDS) {
      const oldest = recentCommandsByItemId.keys().next().value;
      if (oldest !== undefined) {
        recentCommandsByItemId.delete(oldest);
      }
    }
    recentCommandsByItemId.set(key, cmd);
  }

  function indexBgTaskEvents(
    threadId: string,
    events: readonly ThreadEventRow[],
  ): { maxBoundarySeq: number } {
    let maxBoundarySeq = 0;
    const batchCommands = new Map<string, string>();

    const upsertBgStmt = db.prepare(
      `INSERT INTO bg_tasks (
         thread_id, item_id, opened_seq, task_type, description,
         parent_tool_call_id, command, output_file, settled
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_id, item_id) DO UPDATE SET
         opened_seq = CASE
           WHEN excluded.opened_seq > 0 AND bg_tasks.opened_seq > 0
             THEN MIN(bg_tasks.opened_seq, excluded.opened_seq)
           ELSE MAX(bg_tasks.opened_seq, excluded.opened_seq)
         END,
         task_type = COALESCE(NULLIF(excluded.task_type, ''), bg_tasks.task_type),
         description = COALESCE(NULLIF(excluded.description, ''), bg_tasks.description),
         parent_tool_call_id = COALESCE(excluded.parent_tool_call_id, bg_tasks.parent_tool_call_id),
         command = COALESCE(excluded.command, bg_tasks.command),
         output_file = COALESCE(excluded.output_file, bg_tasks.output_file),
         settled = MAX(bg_tasks.settled, excluded.settled)`,
    );
    const fillCommandByParentStmt = db.prepare(
      `UPDATE bg_tasks
       SET command = COALESCE(command, ?)
       WHERE thread_id = ? AND parent_tool_call_id = ?`,
    );

    const runTx = db.transaction((rows: readonly ThreadEventRow[]) => {
      for (const ev of rows) {
        switch (ev.type) {
          case "thread/started": {
            if (ev.seq > maxBoundarySeq) maxBoundarySeq = ev.seq;
            break;
          }
          case "thread/identity": {
            if (!hasParentToolCallId(ev.data) && ev.seq > maxBoundarySeq) {
              maxBoundarySeq = ev.seq;
            }
            break;
          }
          case "thread/context/cleared": {
            if (ev.seq > maxBoundarySeq) maxBoundarySeq = ev.seq;
            break;
          }
          case "item/started":
          case "item/completed": {
            const item = ev.data.item;
            if (item.type === "commandExecution") {
              batchCommands.set(item.id, item.command);
              rememberRecentCommand(item.id, item.command);
              fillCommandByParentStmt.run(item.command, threadId, item.id);
            } else if (item.type === "backgroundTask") {
              const parentId = item.parentToolCallId ?? null;
              const cmd = parentId
                ? (batchCommands.get(parentId) ?? recentCommandsByItemId.get(parentId) ?? null)
                : null;
              const isSettled =
                ev.type === "item/completed" ||
                (item.taskStatus !== "running" &&
                  item.taskStatus !== "pending" &&
                  item.taskStatus !== "paused");
              upsertBgStmt.run(
                threadId,
                item.id,
                ev.seq,
                item.taskType,
                item.description,
                parentId,
                cmd,
                item.outputFile ?? null,
                isSettled ? 1 : 0,
              );
            }
            break;
          }
          case "item/backgroundTask/progress":
          case "item/backgroundTask/completed": {
            const item = ev.data.item;
            const parentId = item.parentToolCallId ?? null;
            const cmd = parentId
              ? (batchCommands.get(parentId) ?? recentCommandsByItemId.get(parentId) ?? null)
              : null;
            const isSettled =
              ev.type === "item/backgroundTask/completed" ||
              (item.taskStatus !== "running" &&
                item.taskStatus !== "pending" &&
                item.taskStatus !== "paused");
            upsertBgStmt.run(
              threadId,
              item.id,
              0,
              item.taskType,
              item.description,
              parentId,
              cmd,
              item.outputFile ?? null,
              isSettled ? 1 : 0,
            );
            break;
          }
          default:
            break;
        }
      }
    });

    runTx(events);
    return { maxBoundarySeq };
  }

  function ensureThreadStateRow(params: {
    threadId: string;
    projectId: string;
    hostId?: string | null;
    providerId?: string | null;
    model?: string | null;
    enabled?: boolean;
    configuredTools?: 0 | 1 | 2;
    sourceThreadId?: string | null;
  }): ThreadStateRow {
    const now = Date.now();
    const copyCheckpointsFrom = (sourceThreadId: string): void => {
      const sourceCps = db
        .prepare(`SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY cp_number ASC`)
        .all(sourceThreadId) as CheckpointRow[];
      const insertCp = db.prepare(
        `INSERT OR IGNORE INTO checkpoints (
           thread_id, cp_number, created_at_ms, staged_at_seq, clear_seq,
           tokens_before, pinned, brief, mechanical_footer, next_step, trigger_kind
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const cp of sourceCps) {
        insertCp.run(
          params.threadId,
          cp.cp_number,
          cp.created_at_ms,
          cp.staged_at_seq,
          cp.clear_seq,
          cp.tokens_before,
          cp.pinned,
          cp.brief,
          cp.mechanical_footer,
          cp.next_step,
          cp.trigger_kind,
        );
      }
    };

    const runTx = db.transaction((): ThreadStateRow => {
      const existing = getThreadState(db, params.threadId);
      if (existing) {
        const nextProjectId =
          existing.project_id === "unknown" && params.projectId !== "unknown"
            ? params.projectId
            : existing.project_id;
        const nextHost = params.hostId ?? existing.host_id;
        const nextProvider = params.providerId ?? existing.provider_id;
        const nextModel = params.model ?? existing.last_model;
        const nextEnabled =
          params.enabled !== undefined ? (params.enabled ? 1 : 0) : existing.enabled;
        const nextConfiguredTools =
          params.configuredTools !== undefined
            ? params.configuredTools
            : existing.configured_tools;
        const nextSourceThreadId =
          existing.source_thread_id ?? params.sourceThreadId ?? null;

        // Recover if an earlier fallback created an "unknown" placeholder before sourceThreadId was known.
        if (
          existing.project_id === "unknown" &&
          existing.source_thread_id === null &&
          existing.active_memory === 0 &&
          existing.checkpoint_count === 0 &&
          existing.applied_at_clear_seq === 0 &&
          nextSourceThreadId !== null
        ) {
          const source = getThreadState(db, nextSourceThreadId);
          if (source) {
            db.prepare(
              `UPDATE thread_state
               SET project_id = ?, host_id = ?, provider_id = ?, source_thread_id = ?,
                   last_model = ?, enabled = ?, configured_tools = ?,
                   active_memory = ?, pinned = ?, brief = ?, mechanical_footer = ?,
                   checkpoint_count = ?,
                   context_window_tokens = COALESCE(context_window_tokens, ?),
                   auto_compact_tokens = COALESCE(auto_compact_tokens, ?),
                   updated_at_ms = ?
               WHERE thread_id = ?`,
            ).run(
              nextProjectId,
              nextHost,
              nextProvider,
              nextSourceThreadId,
              nextModel,
              nextEnabled,
              nextConfiguredTools,
              source.active_memory,
              source.pinned,
              source.brief,
              source.mechanical_footer,
              source.checkpoint_count,
              source.context_window_tokens,
              source.auto_compact_tokens,
              now,
              params.threadId,
            );
            copyCheckpointsFrom(nextSourceThreadId);
            return getThreadState(db, params.threadId)!;
          }
        }

        if (
          nextProjectId !== existing.project_id ||
          nextHost !== existing.host_id ||
          nextProvider !== existing.provider_id ||
          nextModel !== existing.last_model ||
          nextEnabled !== existing.enabled ||
          nextConfiguredTools !== existing.configured_tools ||
          nextSourceThreadId !== existing.source_thread_id
        ) {
          db.prepare(
            `UPDATE thread_state
             SET project_id = ?, host_id = ?, provider_id = ?, source_thread_id = ?,
                 last_model = ?, enabled = ?, configured_tools = ?, updated_at_ms = ?
             WHERE thread_id = ?`,
          ).run(
            nextProjectId,
            nextHost,
            nextProvider,
            nextSourceThreadId,
            nextModel,
            nextEnabled,
            nextConfiguredTools,
            now,
            params.threadId,
          );
          return getThreadState(db, params.threadId)!;
        }
        return existing;
      }

      const sourceThreadId = params.sourceThreadId ?? null;
      const source = sourceThreadId ? getThreadState(db, sourceThreadId) : undefined;
      const enabledVal = (params.enabled ?? currentSettings.enabledByDefault) ? 1 : 0;
      const configuredToolsVal = params.configuredTools ?? 0;

      if (source && sourceThreadId) {
        db.prepare(
          `INSERT INTO thread_state (
             thread_id, project_id, host_id, provider_id, source_thread_id, enabled,
             active_memory, pinned, brief, mechanical_footer, checkpoint_count,
             applied_at_clear_seq, auto_continue_chain, overflow_recovered_since_idle,
             pending_checkpoint, last_indexed_seq, last_used_tokens, last_cached_tokens,
             context_window_tokens, auto_compact_tokens, compaction_gen, turn_started_at_ms,
             last_model, tool_calls_since_clear, configured_tools, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, ?, ?, 0, 0, ?, 0, ?, ?)`,
        ).run(
          params.threadId,
          params.projectId,
          params.hostId ?? null,
          params.providerId ?? null,
          sourceThreadId,
          enabledVal,
          source.active_memory,
          source.pinned,
          source.brief,
          source.mechanical_footer,
          source.checkpoint_count,
          source.context_window_tokens,
          source.auto_compact_tokens,
          params.model ?? null,
          configuredToolsVal,
          now,
        );
        copyCheckpointsFrom(sourceThreadId);
        return getThreadState(db, params.threadId)!;
      }

      db.prepare(
        `INSERT INTO thread_state (
           thread_id, project_id, host_id, provider_id, source_thread_id, enabled,
           last_model, configured_tools, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        params.threadId,
        params.projectId,
        params.hostId ?? null,
        params.providerId ?? null,
        sourceThreadId,
        enabledVal,
        params.model ?? null,
        configuredToolsVal,
        now,
      );
      return getThreadState(db, params.threadId)!;
    });

    return runTx();
  }

  async function refreshBlackholeState(): Promise<boolean> {
    try {
      const result = await bb.sdk.plugins.list();
      const next = result.plugins.some((p) => p.id === "blackhole" && p.enabled);
      if (next !== isBlackholeRunning) {
        isBlackholeRunning = next;
        bb.rpc.experimental_invalidate(["freehand:global"]);
      }
      return isBlackholeRunning;
    } catch (err) {
      bb.log.warn(
        `Failed to query plugins for blackhole coexistence check: ${err instanceof Error ? err.message : String(err)}`,
      );
      return isBlackholeRunning;
    }
  }

  function recordProfileDir(
    hostId: string,
    kind: "gemini" | "claude" | "codex" | "pi" | "omp",
    dirPath: string,
  ): boolean {
    const trimmed = dirPath.trim();
    if (!trimmed) return false;
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO host_profile_dirs (host_id, kind, dir_path, updated_at_ms)
         VALUES (?, ?, ?, ?)`,
      )
      .run(hostId, kind, trimmed, Date.now());
    return info.changes > 0;
  }

  async function getScannedEnvProfileDirs(): Promise<ScannedEnvProfileDirs> {
    const now = Date.now();
    if (envProfileDirsCache && envProfileDirsCache.expiresAtMs > now) {
      return envProfileDirsCache;
    }
    if (envProfileDirsInflight) {
      return envProfileDirsInflight;
    }

    const genAtStart = envProfileScanGen;
    const scanPromise = (async (): Promise<ScannedEnvProfileDirs> => {
      const gemini = new Set<string>();
      const claude = new Set<string>();
      const codex = new Set<string>();
      const pi = new Set<string>();
      const omp = new Set<string>();

      const collectVars = (
        vars: ReadonlyArray<{ name: string; value: string | null }> | undefined,
      ) => {
        if (!vars) return;
        for (const entry of vars) {
          if (typeof entry.value !== "string" || !entry.value.trim()) continue;
          const val = entry.value.trim();
          if (entry.name === "BB_ANTIGRAVITY_GEMINI_DIR") gemini.add(val);
          else if (entry.name === "CLAUDE_CONFIG_DIR") claude.add(val);
          else if (entry.name === "CODEX_HOME") codex.add(val);
          else if (entry.name === "PI_CODING_AGENT_DIR") pi.add(val);
          else if (
            (entry.name === "OMP_PROFILE" || entry.name === "PI_PROFILE") &&
            val !== "default" &&
            /^[A-Za-z0-9_-]+$/.test(val)
          ) {
            omp.add(`~/.omp/profiles/${val}/agent`);
          }
        }
      };

      const [sysRes, projectsRes] = await Promise.allSettled([
        bb.sdk.system.machineEnvironment(),
        bb.sdk.projects.list({ includePersonal: true }),
      ]);

      if (sysRes.status === "fulfilled") {
        collectVars(sysRes.value.variables);
      } else {
        bb.log.debug(
          `Skipping system machineEnvironment scan: ${sysRes.reason instanceof Error ? sysRes.reason.message : String(sysRes.reason)}`,
        );
      }

      if (projectsRes.status === "fulfilled") {
        const projEnvResults = await Promise.allSettled(
          projectsRes.value.map((proj) =>
            bb.sdk.projects.machineEnvironment({ projectId: proj.id }),
          ),
        );
        for (let i = 0; i < projEnvResults.length; i++) {
          const res = projEnvResults[i]!;
          if (res.status === "fulfilled") {
            collectVars(res.value.variables);
            collectVars(res.value.inheritedVariables);
          } else {
            const projId = projectsRes.value[i]?.id ?? "unknown";
            bb.log.debug(
              `Skipping project ${projId} machineEnvironment scan: ${res.reason instanceof Error ? res.reason.message : String(res.reason)}`,
            );
          }
        }
      } else {
        bb.log.debug(
          `Skipping projects.list scan: ${projectsRes.reason instanceof Error ? projectsRes.reason.message : String(projectsRes.reason)}`,
        );
      }

      const snapshot: ScannedEnvProfileDirs = {
        gemini: Array.from(gemini),
        claude: Array.from(claude),
        codex: Array.from(codex),
        pi: Array.from(pi),
        omp: Array.from(omp),
        expiresAtMs: Date.now() + CACHE_TTL_MS,
      };
      if (envProfileScanGen === genAtStart) {
        envProfileDirsCache = snapshot;
      }
      return snapshot;
    })();

    envProfileDirsInflight = scanPromise;
    try {
      return await scanPromise;
    } finally {
      if (envProfileDirsInflight === scanPromise) {
        envProfileDirsInflight = null;
      }
    }
  }

  async function resolveProfileDirsForHost(hostId: string): Promise<{
    geminiDirs: string[];
    claudeDirs: string[];
    codexHomes: string[];
    piAgentDirs: string[];
    ompAgentDirs: string[];
  }> {
    const gemini = new Set<string>(["~/.gemini"]);
    const claude = new Set<string>(["~/.claude"]);
    const codex = new Set<string>(["~/.codex"]);
    const pi = new Set<string>(["~/.pi/agent"]);
    const omp = new Set<string>(["~/.omp/agent"]);

    const stored = db
      .prepare(`SELECT kind, dir_path FROM host_profile_dirs WHERE host_id = ?`)
      .all(hostId) as Array<{ kind: string; dir_path: string }>;
    for (const row of stored) {
      if (row.kind === "gemini") gemini.add(row.dir_path);
      else if (row.kind === "claude") claude.add(row.dir_path);
      else if (row.kind === "codex") codex.add(row.dir_path);
      else if (row.kind === "pi") pi.add(row.dir_path);
      else if (row.kind === "omp") omp.add(row.dir_path);
    }

    const scanned = await getScannedEnvProfileDirs();
    for (const dir of scanned.gemini) gemini.add(dir);
    for (const dir of scanned.claude) claude.add(dir);
    for (const dir of scanned.codex) codex.add(dir);
    for (const dir of scanned.pi) pi.add(dir);
    for (const dir of scanned.omp) omp.add(dir);

    return {
      geminiDirs: Array.from(gemini),
      claudeDirs: Array.from(claude),
      codexHomes: Array.from(codex),
      piAgentDirs: Array.from(pi),
      ompAgentDirs: Array.from(omp),
    };
  }

  async function syncHooksForHost(hostId: string, enabled: boolean) {
    const dirs = await resolveProfileDirsForHost(hostId);
    return hostClient.call(
      "syncHooks",
      {
        enabled,
        geminiDirs: dirs.geminiDirs,
        claudeDirs: dirs.claudeDirs,
        codexHomes: dirs.codexHomes,
        piAgentDirs: dirs.piAgentDirs,
        ompAgentDirs: dirs.ompAgentDirs,
      },
      { hostId },
    );
  }

  async function syncHooksAllHosts(enabled: boolean): Promise<
    Array<{
      hostId: string;
      ok: boolean;
      error?: string;
      hookPath?: string;
    }>
  > {
    const hosts = await bb.sdk.hosts.list();
    const connected = hosts.filter((h) => h.status === "connected");
    return Promise.all(
      connected.map(async (host) => {
        try {
          const res = await syncHooksForHost(host.id, enabled);
          return { hostId: host.id, ok: true, hookPath: res.hookPath };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          bb.log.warn(`syncHooks failed on host ${host.id}: ${message}`);
          return { hostId: host.id, ok: false, error: message };
        }
      }),
    );
  }

  async function resolveEnvironmentInfo(
    environmentId: string | null,
  ): Promise<{ path: string | null; hostId: string | null }> {
    if (!environmentId) return { path: null, hostId: null };
    const now = Date.now();
    const cached = envCache.get(environmentId);
    if (cached && cached.expiresAtMs > now) {
      return { path: cached.path, hostId: cached.hostId };
    }
    try {
      const env = await bb.sdk.environments.get({ environmentId });
      const info = { path: env.path ?? null, hostId: env.hostId ?? null };
      envCache.set(environmentId, { ...info, expiresAtMs: now + CACHE_TTL_MS });
      return info;
    } catch (err) {
      bb.log.debug(
        `Failed to resolve environment ${environmentId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { path: null, hostId: null };
    }
  }

  function canCheckpointForState(state: ThreadStateRow): boolean {
    if (state.configured_tools === 2) return true;
    if (state.configured_tools === 0 || state.configured_tools === 1) return false;
    // Legacy pre-v0.2.5 migrated rows (-1): infer whether configure() attached checkpointing.
    if (state.last_model === null && state.checkpoint_count === 0) return false;
    if (
      !currentSettings.allowSmallModels &&
      typeof state.last_model === "string" &&
      SMALL_MODEL_RE.test(state.last_model)
    ) {
      return false;
    }
    return true;
  }

  function resolveSessionToolsState(
    state: ThreadStateRow | undefined,
    threadStatus: ThreadDto["status"] | null,
  ): SessionToolsState {
    if (threadStatus === "pending" || !state) {
      return "pending";
    }
    if (state.configured_tools === 2) {
      return "attached";
    }
    if (state.configured_tools === 1) {
      return "read_only";
    }
    if (
      threadStatus === "starting" &&
      state.root_provider_thread_id === null &&
      state.last_used_tokens === 0
    ) {
      return "pending";
    }
    const hasObservedSession =
      state.root_provider_thread_id !== null ||
      state.last_used_tokens > 0 ||
      (state.source_thread_id === null && state.last_indexed_seq > 0);
    if (state.configured_tools === -1) {
      if (state.last_model !== null || state.checkpoint_count > 0) {
        const isSmall =
          !currentSettings.allowSmallModels &&
          typeof state.last_model === "string" &&
          SMALL_MODEL_RE.test(state.last_model);
        return isSmall ? "read_only" : "attached";
      }
      return hasObservedSession ? "unattached" : "pending";
    }
    return hasObservedSession ? "unattached" : "pending";
  }

  function buildSessionSnapshot(state: ThreadStateRow): SessionSnapshot | null {
    if (!state.provider_id || !state.root_provider_thread_id) return null;
    const modelWindow = state.context_window_tokens ?? 0;
    const effective =
      computeEffectiveCeilingTokens(
        state.provider_id,
        state.context_window_tokens,
        state.auto_compact_tokens,
      ) ?? modelWindow;

    return {
      threadId: state.thread_id,
      providerId: state.provider_id,
      model: state.last_model,
      modelContextWindow: modelWindow,
      effectiveCeilingTokens: effective,
      usedTokens: state.last_used_tokens,
      cachedInputTokens: state.last_cached_tokens,
      checkpointCount: state.checkpoint_count,
      compactionGen: state.compaction_gen,
      turnStartedAtMs: state.turn_started_at_ms || state.updated_at_ms,
      updatedAtMs: Date.now(),
      meterStepInterval: currentSettings.meterStepInterval,
      canCheckpoint: canCheckpointForState(state),
      checkpointThreshold: currentSettings.checkpointThreshold,
      stagedAtSeq:
        state.pending_checkpoint === 1
          ? (stagedReminderAtSeqByThread.get(state.thread_id) ?? null)
          : null,
      supersededAtSeq: supersededAtSeqByThread.get(state.thread_id) ?? null,
    };
  }

  async function refreshRecentHostSessions(): Promise<void> {
    if (isBlackholeRunning || !currentSettings.passiveMeterHooks) return;
    const cutoff = Date.now() - 24 * 3600 * 1000;
    const rows = db
      .prepare(
        `SELECT * FROM thread_state
         WHERE enabled = 1
           AND host_id IS NOT NULL
           AND root_provider_thread_id IS NOT NULL
           AND updated_at_ms >= ?
         ORDER BY updated_at_ms DESC
         LIMIT 50`,
      )
      .all(cutoff) as ThreadStateRow[];
    await Promise.allSettled(rows.map((row) => syncHostSession(row)));
  }

  async function syncHostSession(state: ThreadStateRow): Promise<void> {
    if (isBlackholeRunning || !currentSettings.passiveMeterHooks || state.enabled !== 1) return;
    if (!state.host_id || !state.root_provider_thread_id) return;
    const snapshot = buildSessionSnapshot(state);
    if (!snapshot) return;
    try {
      await hostClient.call(
        "writeSession",
        {
          providerThreadId: state.root_provider_thread_id,
          session: snapshot,
        },
        { hostId: state.host_id },
      );
    } catch (err) {
      bb.log.debug(
        `Failed to sync host session for ${state.thread_id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async function syncThreadEvents(
    threadId: string,
    knownThread?: ThreadDto,
  ): Promise<{ state: ThreadStateRow; newEvents: ThreadEventRow[] }> {
    let thread = knownThread;
    let state = getThreadState(db, threadId);

    if (!thread && (!state || !state.host_id || !state.provider_id)) {
      try {
        thread = await bb.sdk.threads.get({ threadId });
      } catch (err) {
        bb.log.debug(
          `Thread lookup failed during sync for ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const envInfo = thread
      ? await resolveEnvironmentInfo(thread.environmentId)
      : { path: null, hostId: state?.host_id ?? null };

    const threadMetaEnabled = !state ? await getThreadMetadataEnabled(threadId) : undefined;

    if (thread) {
      state = ensureThreadStateRow({
        threadId: thread.id,
        projectId: thread.projectId,
        hostId: envInfo.hostId ?? state?.host_id ?? null,
        providerId: thread.providerId,
        enabled: threadMetaEnabled,
        sourceThreadId: thread.sourceThreadId,
      });
    } else if (!state) {
      state = ensureThreadStateRow({
        threadId,
        projectId: "unknown",
        enabled: threadMetaEnabled,
      });
    }

    const allNew = await listThreadEventsAfter(bb, threadId, state.last_indexed_seq);

    // Re-read after awaiting async I/O so synchronous configure() / message.dispatch updates
    // (e.g. last_model, placeholder recovery, auto_continue_chain resets) are not clobbered.
    state = getThreadState(db, threadId) ?? state;

    if (allNew.length === 0) {
      return { state, newEvents: [] };
    }

    const startedFromZero = state.last_indexed_seq === 0;
    const cursor = Math.max(state.last_indexed_seq, allNew[allNew.length - 1]!.seq);

    indexThreadEvents(db, allNew, envInfo.path);
    const { maxBoundarySeq } = indexBgTaskEvents(threadId, allNew);

    let rootProviderThreadId = state.root_provider_thread_id;
    let activeMemory = state.active_memory;
    let pinned = state.pinned;
    let brief = state.brief;
    let mechanicalFooter = state.mechanical_footer;
    let appliedAtClearSeq = state.applied_at_clear_seq;
    let lastSessionBoundarySeq = Math.max(state.last_session_boundary_seq, maxBoundarySeq);
    const bgBackfilled = startedFromZero ? 1 : state.bg_backfilled;
    let autoContinueChain = state.auto_continue_chain;
    let overflowRecovered = state.overflow_recovered_since_idle;
    let lastUsedTokens = state.last_used_tokens;
    let lastCachedTokens = state.last_cached_tokens;
    let hasContextWindowUsage = state.has_context_window_usage;
    let contextWindowTokens = state.context_window_tokens;
    let autoCompactTokens = state.auto_compact_tokens;
    let compactionGen = state.compaction_gen;
    let turnStartedAtMs = state.turn_started_at_ms;
    let lastModel = state.last_model;
    let toolCallsSinceClear = state.tool_calls_since_clear;
    let lastCheckpointError = state.last_checkpoint_error;
    let warmCheckpointRequested = state.warm_checkpoint_requested;
    let pendingCheckpoint = state.pending_checkpoint;
    let stagedForce = state.staged_force;
    let stagedPinned = state.staged_pinned;
    let stagedBrief = state.staged_brief;
    let stagedNextStep = state.staged_next_step;
    let stagedPausedNextStep = state.staged_paused_next_step;
    let stagedAtSeq = state.staged_at_seq;
    let draftPinned = state.draft_pinned;
    let draftBrief = state.draft_brief;
    let draftAtSeq = state.draft_at_seq;

    const isFork = state.source_thread_id !== null;
    const isProviderSessionOwnedByOther = (providerThreadId: string): boolean =>
      Boolean(
        db
          .prepare(
            `SELECT 1 FROM thread_state
             WHERE root_provider_thread_id = ? AND thread_id != ?
             LIMIT 1`,
          )
          .get(providerThreadId, threadId),
      );

    let sessionDirty = false;
    let stagedClearedInSync = false;
    let discoveredNewProfileDir = false;

    const dropStagedInSync = (reason: string | null): void => {
      pendingCheckpoint = 0;
      warmCheckpointRequested = 0;
      stagedForce = 0;
      stagedPinned = null;
      stagedBrief = null;
      stagedNextStep = null;
      stagedPausedNextStep = null;
      stagedAtSeq = null;
      stagedReminderAtSeqByThread.delete(threadId);
      if (reason !== null) {
        lastCheckpointError = reason;
      }
      stagedClearedInSync = true;
      sessionDirty = true;
    };

    for (const ev of allNew) {
      switch (ev.type) {
        case "thread/identity": {
          if (!hasParentToolCallId(ev.data)) {
            if (rootProviderThreadId !== ev.data.providerThreadId) {
              rootProviderThreadId = ev.data.providerThreadId;
              sessionDirty = true;
            }
          }
          break;
        }
        case "turn/started": {
          if (!ev.data.parentToolCallId) {
            if (isFork && !rootProviderThreadId) {
              // BB copies historical turn/started rows from the source thread before the
              // fork opens its own provider session; wait for the fork's own session events.
              break;
            }
            if (
              !rootProviderThreadId &&
              ev.data.providerThreadId &&
              !isProviderSessionOwnedByOther(ev.data.providerThreadId)
            ) {
              rootProviderThreadId = ev.data.providerThreadId;
            }
            if (rootProviderThreadId) {
              turnStartedAtMs = ev.createdAt;
              supersededAtSeqByThread.delete(threadId);
              sessionDirty = true;
            }
          }
          break;
        }
        case "thread/tokenUsage/updated": {
          if (
            !rootProviderThreadId &&
            ev.data.providerThreadId &&
            isProviderSessionOwnedByOther(ev.data.providerThreadId)
          ) {
            break;
          }
          if (!rootProviderThreadId || ev.data.providerThreadId === rootProviderThreadId) {
            if (!rootProviderThreadId) {
              rootProviderThreadId = ev.data.providerThreadId;
            }
            const last = ev.data.tokenUsage.last;
            const computedTotal =
              last.totalTokens > 0
                ? last.totalTokens
                : last.inputTokens + last.cachedInputTokens + last.outputTokens;
            const rawCached = last.cacheReadInputTokens ?? last.cachedInputTokens;
            if (hasContextWindowUsage === 0) {
              lastUsedTokens = computedTotal;
              lastCachedTokens = rawCached;
            } else if (computedTotal > 0 && lastUsedTokens > 0) {
              // tokenUsage.last can sum multiple LLM calls in a turn; keep live window occupancy
              // from contextWindowUsage and scale only the cache-hit share into window units.
              lastCachedTokens = Math.min(
                lastUsedTokens,
                Math.round((rawCached / computedTotal) * lastUsedTokens),
              );
            }
            if (ev.data.tokenUsage.modelContextWindow !== null) {
              contextWindowTokens = ev.data.tokenUsage.modelContextWindow;
            }
            sessionDirty = true;
          }
          break;
        }
        case "thread/contextWindowUsage/updated": {
          if (
            !rootProviderThreadId &&
            ev.data.providerThreadId &&
            isProviderSessionOwnedByOther(ev.data.providerThreadId)
          ) {
            break;
          }
          if (!rootProviderThreadId || ev.data.providerThreadId === rootProviderThreadId) {
            if (!rootProviderThreadId) {
              rootProviderThreadId = ev.data.providerThreadId;
            }
            const cw = ev.data.contextWindowUsage;
            if (cw.usedTokens !== null) {
              if (hasContextWindowUsage === 0 && lastUsedTokens > 0 && lastCachedTokens > 0) {
                lastCachedTokens = Math.min(
                  cw.usedTokens,
                  Math.round((lastCachedTokens / lastUsedTokens) * cw.usedTokens),
                );
              } else if (lastCachedTokens > cw.usedTokens) {
                lastCachedTokens = cw.usedTokens;
              }
              lastUsedTokens = cw.usedTokens;
              hasContextWindowUsage = 1;
            }
            if (cw.modelContextWindow !== null && cw.modelContextWindow > 0) {
              contextWindowTokens = cw.modelContextWindow;
            }
            if (cw.snapshot) {
              autoCompactTokens = cw.snapshot.autoCompactAtTokens;
              if (cw.snapshot.model) {
                lastModel = cw.snapshot.model;
              }
            }
            sessionDirty = true;
          }
          break;
        }
        case "thread/compacted": {
          if (isFork && !rootProviderThreadId && pendingCheckpoint !== 1) {
            break;
          }
          if (!rootProviderThreadId || ev.data.providerThreadId === rootProviderThreadId) {
            compactionGen += 1;
            lastCachedTokens = 0;
            supersededAtSeqByThread.delete(threadId);
            if (pendingCheckpoint === 1 && ev.seq > (stagedAtSeq ?? 0)) {
              dropStagedInSync(
                "Staged checkpoint cancelled because provider auto-compaction ran first.",
              );
            }
            sessionDirty = true;
          }
          break;
        }
        case "turn/input/accepted": {
          if (
            pendingCheckpoint === 1 &&
            !hasParentToolCallId(ev.data) &&
            ev.seq > (stagedAtSeq ?? 0) &&
            (!rootProviderThreadId ||
              !ev.data.providerThreadId ||
              ev.data.providerThreadId === rootProviderThreadId)
          ) {
            supersededAtSeqByThread.set(threadId, ev.seq);
            dropStagedInSync(
              "Staged checkpoint skipped because a follow-up message arrived before turn end.",
            );
          }
          break;
        }
        case "system/thread/interrupted": {
          if (pendingCheckpoint === 1 && ev.seq > (stagedAtSeq ?? 0)) {
            supersededAtSeqByThread.delete(threadId);
            dropStagedInSync("Staged checkpoint cancelled because the turn was interrupted.");
          } else if (supersededAtSeqByThread.delete(threadId)) {
            sessionDirty = true;
          }
          break;
        }
        case "thread/context/cleared": {
          if (isFork && !rootProviderThreadId && pendingCheckpoint !== 1) {
            // Absorb any historical clear copied from the source thread without wiping
            // carried-over working memory.
            appliedAtClearSeq = Math.max(appliedAtClearSeq, ev.seq);
            lastSessionBoundarySeq = Math.max(lastSessionBoundarySeq, ev.seq);
            break;
          }
          if (ev.seq > appliedAtClearSeq) {
            // Manual clear (e.g. `bb thread clear`): drop active working memory, keep recall checkpoints.
            activeMemory = 0;
            pinned = null;
            brief = null;
            mechanicalFooter = null;
            appliedAtClearSeq = ev.seq;
            lastSessionBoundarySeq = Math.max(lastSessionBoundarySeq, ev.seq);
            autoContinueChain = 0;
            overflowRecovered = 0;
            toolCallsSinceClear = 0;
            lastUsedTokens = 0;
            lastCachedTokens = 0;
            hasContextWindowUsage = 0;
            lastCheckpointError = null;
            draftPinned = null;
            draftBrief = null;
            draftAtSeq = null;
            supersededAtSeqByThread.delete(threadId);
            if (pendingCheckpoint === 1) {
              dropStagedInSync(null);
            }
            sessionDirty = true;
          }
          break;
        }
        case "item/completed": {
          const item = ev.data.item;
          if (
            (!isFork || rootProviderThreadId !== null || pendingCheckpoint === 1) &&
            !item.parentToolCallId &&
            (item.type === "commandExecution" ||
              item.type === "fileChange" ||
              item.type === "toolCall" ||
              item.type === "webSearch" ||
              item.type === "webFetch" ||
              item.type === "search" ||
              item.type === "delegation")
          ) {
            toolCallsSinceClear += 1;
            const isCheckpointTool =
              item.type === "toolCall" &&
              (item.tool === "freehand_checkpoint" ||
                item.tool.endsWith("_freehand_checkpoint"));
            if (
              pendingCheckpoint === 1 &&
              !isCheckpointTool &&
              ev.seq > (stagedAtSeq ?? 0) &&
              !stagedReminderAtSeqByThread.has(threadId)
            ) {
              stagedReminderAtSeqByThread.set(threadId, ev.seq);
              sessionDirty = true;
            }
          }
          break;
        }
        case "provider.env-resolved": {
          if (state.host_id) {
            for (const entry of ev.data.entries) {
              if (!entry.value) continue;
              const trimmed = entry.value.trim();
              if (!trimmed) continue;
              if (entry.name === "BB_ANTIGRAVITY_GEMINI_DIR") {
                discoveredNewProfileDir ||= recordProfileDir(
                  state.host_id,
                  "gemini",
                  trimmed,
                );
              } else if (entry.name === "CLAUDE_CONFIG_DIR") {
                discoveredNewProfileDir ||= recordProfileDir(
                  state.host_id,
                  "claude",
                  trimmed,
                );
              } else if (entry.name === "CODEX_HOME") {
                discoveredNewProfileDir ||= recordProfileDir(
                  state.host_id,
                  "codex",
                  trimmed,
                );
              } else if (entry.name === "PI_CODING_AGENT_DIR") {
                const targetKind = state.provider_id?.includes("omp") ? "omp" : "pi";
                discoveredNewProfileDir ||= recordProfileDir(
                  state.host_id,
                  targetKind,
                  trimmed,
                );
              } else if (
                (entry.name === "OMP_PROFILE" || entry.name === "PI_PROFILE") &&
                trimmed !== "default" &&
                /^[A-Za-z0-9_-]+$/.test(trimmed)
              ) {
                discoveredNewProfileDir ||= recordProfileDir(
                  state.host_id,
                  "omp",
                  `~/.omp/profiles/${trimmed}/agent`,
                );
              }
            }
          }
          break;
        }
        default:
          break;
      }
    }

    const now = Date.now();
    db.prepare(
      `UPDATE thread_state
       SET root_provider_thread_id = ?,
           active_memory = ?,
           pinned = ?,
           brief = ?,
           mechanical_footer = ?,
           applied_at_clear_seq = ?,
           last_session_boundary_seq = ?,
           bg_backfilled = ?,
           auto_continue_chain = ?,
           overflow_recovered_since_idle = ?,
           last_indexed_seq = ?,
           last_used_tokens = ?,
           last_cached_tokens = ?,
           has_context_window_usage = ?,
           context_window_tokens = ?,
           auto_compact_tokens = ?,
           compaction_gen = ?,
           turn_started_at_ms = ?,
           last_model = ?,
           tool_calls_since_clear = ?,
           last_checkpoint_error = ?,
           warm_checkpoint_requested = ?,
           pending_checkpoint = ?,
           staged_force = ?,
           staged_pinned = ?,
           staged_brief = ?,
           staged_next_step = ?,
           staged_paused_next_step = ?,
           staged_at_seq = ?,
           draft_pinned = ?,
           draft_brief = ?,
           draft_at_seq = ?,
           updated_at_ms = ?
       WHERE thread_id = ?`,
    ).run(
      rootProviderThreadId,
      activeMemory,
      pinned,
      brief,
      mechanicalFooter,
      appliedAtClearSeq,
      lastSessionBoundarySeq,
      bgBackfilled,
      autoContinueChain,
      overflowRecovered,
      cursor,
      lastUsedTokens,
      lastCachedTokens,
      hasContextWindowUsage,
      contextWindowTokens,
      autoCompactTokens,
      compactionGen,
      turnStartedAtMs,
      lastModel,
      toolCallsSinceClear,
      lastCheckpointError,
      warmCheckpointRequested,
      pendingCheckpoint,
      stagedForce,
      stagedPinned,
      stagedBrief,
      stagedNextStep,
      stagedPausedNextStep,
      stagedAtSeq,
      draftPinned,
      draftBrief,
      draftAtSeq,
      now,
      threadId,
    );

    const updated = getThreadState(db, threadId)!;
    if (sessionDirty) {
      await syncHostSession(updated);
    }
    if (stagedClearedInSync) {
      await bb.experimental_hooks.recheck("message.dispatch");
      bb.rpc.experimental_invalidate([`freehand:thread:${threadId}`]);
    }
    if (discoveredNewProfileDir && updated.host_id && currentSettings.passiveMeterHooks) {
      void syncHooksForHost(updated.host_id, true).catch((err) => {
        bb.log.warn(
          `Failed to reconcile discovered profile dir hooks on ${updated.host_id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    return { state: updated, newEvents: allNew };
  }

  async function findLatestClearSeq(threadId: string, fallbackSeq: number): Promise<number> {
    const clearEvents = await bb.sdk.threads.events.list({
      threadId,
      order: "desc",
      types: ["thread/context/cleared"],
      limit: 5,
    });
    const newest = clearEvents[0];
    return newest ? newest.seq : fallbackSeq;
  }

  async function inspectActiveTurnBlockers(threadId: string): Promise<{
    pendingQueuedInputs: number;
    openCommands: string[];
  }> {
    try {
      const controlEvents = await bb.sdk.threads.events.list({
        threadId,
        order: "desc",
        types: [
          "turn/started",
          "turn/completed",
          "client/turn/requested",
          "client/turn/rejected",
          "turn/input/accepted",
        ],
        limit: 100,
      });

      const settledRequestIds = new Set<string>();
      const pendingRequestIds = new Set<string>();
      let turnStartSeq: number | null = null;

      for (const ev of controlEvents) {
        if (ev.type === "turn/completed") {
          if (!hasParentToolCallId(ev.data)) break;
          continue;
        }
        if (ev.type === "turn/started") {
          if (!ev.data.parentToolCallId) {
            turnStartSeq = ev.seq;
            break;
          }
          continue;
        }
        if (ev.type === "turn/input/accepted") {
          if (!hasParentToolCallId(ev.data) && ev.data.clientRequestId) {
            settledRequestIds.add(ev.data.clientRequestId);
          }
          continue;
        }
        if (ev.type === "client/turn/rejected") {
          if (ev.data.requestId) {
            settledRequestIds.add(ev.data.requestId);
          }
          continue;
        }
        if (ev.type === "client/turn/requested") {
          const rid = ev.data.requestId;
          if (rid && !settledRequestIds.has(rid)) {
            pendingRequestIds.add(rid);
          }
        }
      }

      const completedCommandIds = new Set<string>();
      const openCommandMap = new Map<string, string>();
      if (turnStartSeq !== null) {
        let beforeSeq: number | undefined;
        for (let pageIdx = 0; pageIdx < 20; pageIdx++) {
          const page = await bb.sdk.threads.events.list({
            threadId,
            afterSeq: turnStartSeq,
            ...(beforeSeq !== undefined ? { beforeSeq } : {}),
            order: "desc",
            types: ["item/started", "item/completed"],
            limit: 100,
          });
          if (page.length === 0) break;
          for (const ev of page) {
            if (ev.type === "item/completed" && ev.data.item.type === "commandExecution") {
              completedCommandIds.add(ev.data.item.id);
            } else if (
              ev.type === "item/started" &&
              ev.data.item.type === "commandExecution" &&
              !ev.data.item.parentToolCallId &&
              !completedCommandIds.has(ev.data.item.id)
            ) {
              openCommandMap.set(ev.data.item.id, ev.data.item.command);
            }
          }
          const oldestSeq = page[page.length - 1]!.seq;
          if (page.length < 100 || (beforeSeq !== undefined && oldestSeq >= beforeSeq)) break;
          beforeSeq = oldestSeq;
        }
      }

      const openCommands = Array.from(openCommandMap.values())
        .reverse()
        .map((cmd) => {
          const singleLine = cmd.replace(/\s+/g, " ").trim();
          return singleLine.length > 60 ? `${singleLine.slice(0, 57)}...` : singleLine;
        });
      return {
        pendingQueuedInputs: pendingRequestIds.size,
        openCommands,
      };
    } catch (err) {
      bb.log.debug(
        `inspectActiveTurnBlockers failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { pendingQueuedInputs: 0, openCommands: [] };
    }
  }

  async function classifyActiveBackgroundTasks(
    threadId: string,
    initialState: ThreadStateRow,
  ): Promise<{
    liveSubagents: Array<{ itemId: string; description: string; taskType: string }>;
    carriedCommands: CarriedBackgroundCommand[];
  }> {
    const bg = await bb.sdk.threads.experimental_backgroundTasks.list({ threadId });
    const rawActive = bg.backgroundTasks.filter(
      (t) => t.taskStatus === "running" || t.taskStatus === "pending",
    );
    if (rawActive.length === 0) {
      return { liveSubagents: [], carriedCommands: [] };
    }

    let state = initialState;
    if (state.bg_backfilled === 0) {
      const fullHistory = await listThreadEventsAfter(bb, threadId, 0);
      const { maxBoundarySeq } = indexBgTaskEvents(threadId, fullHistory);
      db.prepare(
        `UPDATE thread_state
         SET bg_backfilled = 1,
             last_session_boundary_seq = MAX(last_session_boundary_seq, ?),
             updated_at_ms = ?
         WHERE thread_id = ?`,
      ).run(maxBoundarySeq, Date.now(), threadId);
      state = getThreadState(db, threadId) ?? state;
    }

    const sessionFloorSeq = Math.max(
      state.applied_at_clear_seq,
      state.last_session_boundary_seq,
    );
    const getBgStmt = db.prepare(
      `SELECT * FROM bg_tasks WHERE thread_id = ? AND item_id = ?`,
    );

    const liveSubagents: Array<{ itemId: string; description: string; taskType: string }> = [];
    const carriedCommands: CarriedBackgroundCommand[] = [];

    for (const task of rawActive) {
      const meta = getBgStmt.get(threadId, task.itemId) as BgTaskRow | undefined;
      if (meta && meta.opened_seq > 0 && meta.opened_seq < sessionFloorSeq) {
        // Stale pre-reload / pre-clear timeline artifact; ignore completely.
        continue;
      }
      if (isBackgroundAgentTaskType(task.taskType)) {
        liveSubagents.push({
          itemId: task.itemId,
          description: task.description,
          taskType: task.taskType,
        });
      } else {
        carriedCommands.push({
          description: task.description,
          command: meta?.command ?? null,
          outputFile: meta?.output_file ?? null,
        });
      }
    }

    return { liveSubagents, carriedCommands };
  }

  function buildRecoveryBrief(
    threadId: string,
    state: ThreadStateRow,
    isActualOverflow: boolean,
  ): { pinned: string | null; brief: string } {
    const hasFreshDraft = Boolean(
      state.draft_brief && (state.draft_at_seq ?? 0) > state.applied_at_clear_seq,
    );
    const nextPinned =
      hasFreshDraft && state.draft_pinned !== null ? state.draft_pinned : state.pinned;

    if (hasFreshDraft && !isActualOverflow && state.draft_brief) {
      return { pinned: nextPinned, brief: state.draft_brief };
    }

    const recentUser = db
      .prepare(
        `SELECT seq, body FROM recall_entries
         WHERE thread_id = ? AND kind = 'user'
         ORDER BY seq DESC LIMIT 2`,
      )
      .all(threadId) as Array<{ seq: number; body: string }>;

    const recentTools = db
      .prepare(
        `SELECT seq, title FROM recall_entries
         WHERE thread_id = ? AND kind IN ('tool', 'diff')
         ORDER BY seq DESC LIMIT 6`,
      )
      .all(threadId) as Array<{ seq: number; title: string }>;

    const parts: string[] = [
      isActualOverflow
        ? "Recovered automatically after `context-window-exceeded`."
        : "Manual recovery checkpoint (`--recover`).",
    ];
    if (hasFreshDraft && state.draft_brief) {
      parts.push(`Saved draft brief before overflow:\n${state.draft_brief.slice(0, 4_000)}`);
    } else if (state.brief) {
      parts.push(`Prior active brief (CP #${state.checkpoint_count}):\n${state.brief.slice(0, 4_000)}`);
    }
    if (recentUser.length > 0) {
      const userLines = recentUser
        .reverse()
        .map((r) => `- #${r.seq}: ${r.body.replace(/\s+/g, " ").slice(0, 300)}`);
      parts.push(`Recent user requests:\n${userLines.join("\n")}`);
    }
    if (recentTools.length > 0) {
      const toolLines = recentTools.reverse().map((r) => `- #${r.seq}: ${r.title}`);
      parts.push(
        `${isActualOverflow ? "Recent actions before overflow" : "Recent actions"}:\n${toolLines.join("\n")}`,
      );
    }
    parts.push("Use `freehand_recall` to inspect any earlier output or diff verbatim.");
    return { pinned: nextPinned, brief: parts.join("\n\n") };
  }

  function isWarmCheckpointBlocks(
    blocks: ReadonlyArray<{ type: string; visibility?: string; text?: string }>,
  ): boolean {
    return blocks.some(
      (part) =>
        part.type === "text" &&
        part.visibility === "agent-only" &&
        part.text === WARM_CHECKPOINT_PROMPT,
    );
  }

  function isQueuedWarmCheckpoint(entry: QueuedMessageEntry): boolean {
    return (
      entry.originPluginId === bb.pluginId &&
      isWarmCheckpointBlocks(entry.content)
    );
  }

  async function cancelQueuedWarmCheckpoints(
    threadId: string,
    listed?: QueuedMessageList,
  ): Promise<QueuedMessageEntry[]> {
    const entries =
      listed ?? (await bb.sdk.threads.queuedMessages.list({ threadId }));
    const remaining: QueuedMessageEntry[] = [];
    for (const entry of entries) {
      if (!isQueuedWarmCheckpoint(entry)) {
        remaining.push(entry);
        continue;
      }
      if (entry.state === "claimed") {
        continue;
      }
      try {
        await bb.sdk.threads.queuedMessages.delete({
          threadId,
          queuedMessageId: entry.id,
        });
      } catch (err) {
        if (
          err instanceof experimental_BbHttpError &&
          (err.status === 404 || err.status === 409)
        ) {
          bb.log.debug(
            `Queued warm checkpoint ${entry.id} on ${threadId} already dispatched or removed.`,
          );
        } else {
          bb.log.warn(
            `Failed to cancel queued warm checkpoint ${entry.id} on ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
    return remaining;
  }

  async function getThreadMetadataEnabled(
    threadId: string,
  ): Promise<boolean | undefined> {
    try {
      const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
      if (
        meta.metadata &&
        typeof meta.metadata === "object" &&
        !Array.isArray(meta.metadata) &&
        typeof meta.metadata.enabled === "boolean"
      ) {
        return meta.metadata.enabled;
      }
    } catch (err) {
      bb.log.debug(
        `Plugin metadata lookup failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return undefined;
  }

  async function performMechanicalOverflowRecovery(
    threadId: string,
    failedRequestId: string | null,
  ): Promise<{ cpNumber: number; replayed: boolean }> {
    const { state } = await syncThreadEvents(threadId);
    const tokensBefore = state.last_used_tokens;
    const stagedAtSeq = state.last_indexed_seq;
    const nextCpNumber = state.checkpoint_count + 1;

    const isActualOverflow =
      failedRequestId !== null || state.last_error_category === "context-window-exceeded";
    const { liveSubagents, carriedCommands } = await classifyActiveBackgroundTasks(
      threadId,
      state,
    );
    const { pinned: recoveryPinned, brief: recoveryBrief } = buildRecoveryBrief(
      threadId,
      state,
      isActualOverflow,
    );
    const footer = compileMechanicalFooter({
      db,
      threadId,
      stagedAtSeq,
      idleSeq: stagedAtSeq,
      checkpointCount: nextCpNumber,
      willAutoContinue: true,
      carriedBackgroundCommands: carriedCommands,
      abortedSubagents: liveSubagents.map((t) => t.description),
    });

    const remainingQueued = await cancelQueuedWarmCheckpoints(threadId);

    await bb.sdk.threads.clearContext({ threadId });
    const clearSeq = await findLatestClearSeq(threadId, stagedAtSeq);
    const now = Date.now();

    const commitTx = db.transaction(() => {
      db.prepare(
        `INSERT INTO checkpoints (
           thread_id, cp_number, created_at_ms, staged_at_seq, clear_seq,
           tokens_before, pinned, brief, mechanical_footer, next_step, trigger_kind
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'overflow_recovery')`,
      ).run(
        threadId,
        nextCpNumber,
        now,
        stagedAtSeq,
        clearSeq,
        tokensBefore,
        recoveryPinned,
        recoveryBrief,
        footer,
      );

      db.prepare(
        `UPDATE thread_state
         SET active_memory = 1,
             pinned = ?,
             brief = ?,
             mechanical_footer = ?,
             checkpoint_count = ?,
             applied_at_clear_seq = ?,
             last_session_boundary_seq = MAX(last_session_boundary_seq, ?),
             last_indexed_seq = MAX(last_indexed_seq, ?),
             warm_checkpoint_requested = 0,
             pending_checkpoint = 0,
             staged_force = 0,
             staged_pinned = NULL,
             staged_brief = NULL,
             staged_next_step = NULL,
             staged_paused_next_step = NULL,
             staged_at_seq = NULL,
             draft_pinned = NULL,
             draft_brief = NULL,
             draft_at_seq = NULL,
             last_checkpoint_error = NULL,
             tool_calls_since_clear = 0,
             last_used_tokens = 0,
             last_cached_tokens = 0,
             has_context_window_usage = 0,
             last_error_category = NULL,
             updated_at_ms = ?
         WHERE thread_id = ?`,
      ).run(
        recoveryPinned,
        recoveryBrief,
        footer,
        nextCpNumber,
        clearSeq,
        clearSeq,
        clearSeq,
        now,
        threadId,
      );
    });
    commitTx();

    supersededAtSeqByThread.delete(threadId);
    stagedReminderAtSeqByThread.delete(threadId);
    const refreshedState = getThreadState(db, threadId)!;
    await syncHostSession(refreshedState);

    if (remainingQueued.length > 0) {
      await bb.experimental_hooks.recheck("message.dispatch");
      bb.rpc.experimental_invalidate([`freehand:thread:${threadId}`]);
      return { cpNumber: nextCpNumber, replayed: false };
    }

    let replayed = false;
    if (failedRequestId) {
      const reqEvents = await bb.sdk.threads.events.list({
        threadId,
        order: "desc",
        types: ["client/turn/requested"],
        limit: 20,
      });
      const failedReq = reqEvents.find(
        (ev): ev is Extract<ThreadEventRow, { type: "client/turn/requested" }> =>
          ev.type === "client/turn/requested" && ev.data.requestId === failedRequestId,
      );
      if (failedReq && failedReq.data.input.length > 0) {
        const exec = failedReq.data.execution;
        const sendPayload: ThreadSendArgs = {
          threadId,
          mode: "start",
          input: failedReq.data.input,
          ...(exec.model ? { model: exec.model } : {}),
          ...(exec.reasoningLevel ? { reasoningLevel: exec.reasoningLevel } : {}),
          ...(exec.serviceTier ? { serviceTier: exec.serviceTier } : {}),
          ...(isSendablePermissionMode(exec.permissionMode)
            ? { permissionMode: exec.permissionMode }
            : {}),
        };
        try {
          await bb.sdk.threads.send(sendPayload);
          replayed = true;
        } catch (err) {
          bb.log.warn(
            `Overflow recovery re-dispatch declined for ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    bb.rpc.experimental_invalidate([`freehand:thread:${threadId}`]);
    return { cpNumber: nextCpNumber, replayed };
  }

  async function buildThreadInspectorState(threadId: string): Promise<ThreadInspectorState> {
    let state = getThreadState(db, threadId);
    const threadMetaEnabled = await getThreadMetadataEnabled(threadId);
    let threadStatus: ThreadDto["status"] | null = null;
    let queuedWarmCheckpoint = false;

    try {
      const thread = await bb.sdk.threads.get({ threadId });
      threadStatus = thread.status;
      state = getThreadState(db, threadId);
      if (
        !state ||
        state.project_id === "unknown" ||
        (state.source_thread_id === null && thread.sourceThreadId !== null) ||
        (threadMetaEnabled !== undefined && state.enabled !== (threadMetaEnabled ? 1 : 0))
      ) {
        const envInfo = state?.host_id
          ? { path: null, hostId: state.host_id }
          : await resolveEnvironmentInfo(thread.environmentId);
        state = ensureThreadStateRow({
          threadId: thread.id,
          projectId: thread.projectId,
          hostId: envInfo.hostId,
          providerId: thread.providerId,
          enabled: threadMetaEnabled,
          sourceThreadId: thread.sourceThreadId,
        });
      }
    } catch (err) {
      bb.log.debug(
        `Thread lookup failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    try {
      const queued = await bb.sdk.threads.queuedMessages.list({ threadId });
      queuedWarmCheckpoint = queued.some(
        (entry) => isQueuedWarmCheckpoint(entry) && entry.state !== "claimed",
      );
    } catch (err) {
      bb.log.debug(
        `Queued message lookup failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const enabled =
      threadMetaEnabled ??
      (state ? state.enabled === 1 : currentSettings.enabledByDefault);

    const effectiveCeiling = computeEffectiveCeilingTokens(
      state?.provider_id ?? null,
      state?.context_window_tokens ?? null,
      state?.auto_compact_tokens ?? null,
    );

    const canRecoverOverflow =
      state?.last_error_category === "context-window-exceeded" &&
      (threadStatus === "error" || threadStatus === null);
    const sessionToolsState = resolveSessionToolsState(state, threadStatus);

    return {
      threadId,
      isBlackholeRunning,
      enabled,
      enabledByDefault: currentSettings.enabledByDefault,
      activeMemory: Boolean(state?.active_memory),
      pinned: state?.pinned ?? null,
      brief: state?.brief ?? null,
      mechanicalFooter: state?.mechanical_footer ?? null,
      checkpointCount: state?.checkpoint_count ?? 0,
      pendingCheckpoint: Boolean(state?.pending_checkpoint),
      queuedWarmCheckpoint,
      lastUsedTokens: state?.last_used_tokens ?? 0,
      lastCachedTokens: state?.last_cached_tokens ?? 0,
      contextWindowTokens: state?.context_window_tokens ?? null,
      autoCompactTokens: state?.auto_compact_tokens ?? null,
      effectiveCeilingTokens: effectiveCeiling,
      providerId: state?.provider_id ?? null,
      canRecoverOverflow,
      sessionToolsState,
      lastCheckpointError: state?.last_checkpoint_error ?? null,
      checkpoints: listCheckpoints(db, threadId),
    };
  }

  async function triggerWarmOrRecoverCheckpoint(
    threadId: string,
    recover: boolean,
  ): Promise<{
    mode: "warm_prompt" | "overflow_recovery";
    delivery: "sent" | "queued" | "recovered";
    message: string;
  }> {
    if (isBlackholeRunning) {
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: "FreeHand is paused while Blackhole is enabled. Disable Blackhole first.",
      });
    }

    if (recover) {
      const res = await withThreadLock(threadId, () =>
        performMechanicalOverflowRecovery(threadId, null),
      );
      return {
        mode: "overflow_recovery",
        delivery: "recovered",
        message: `Mechanical recovery checkpoint #${res.cpNumber} applied and session context cleared.`,
      };
    }

    return withThreadLock(threadId, async () => {
      const thread = await bb.sdk.threads.get({ threadId });
      const existingState = getThreadState(db, threadId);
      const threadMetaEnabled = await getThreadMetadataEnabled(threadId);
      const effectiveEnabled =
        threadMetaEnabled ??
        (existingState ? existingState.enabled === 1 : currentSettings.enabledByDefault);

      if (!effectiveEnabled) {
        throw new experimental_PluginRpcRefusal({
          code: "conflict",
          message: "FreeHand is disabled for this thread.",
        });
      }

      if (thread.status === "pending") {
        throw new experimental_PluginRpcRefusal({
          code: "conflict",
          message: "Thread has not started yet; nothing to checkpoint.",
        });
      }
      if (thread.status === "stopping") {
        throw new experimental_PluginRpcRefusal({
          code: "conflict",
          message: "Thread is currently stopping; wait for it to settle before checkpointing.",
        });
      }
      if (thread.status === "error") {
        throw new experimental_PluginRpcRefusal({
          code: "conflict",
          message:
            "Thread is in error state; retry/resolve the failed turn or pass --recover for mechanical overflow recovery.",
        });
      }
      if (
        thread.status !== "idle" &&
        thread.status !== "active" &&
        thread.status !== "starting"
      ) {
        throw new experimental_PluginRpcRefusal({
          code: "conflict",
          message: `Thread is currently ${thread.status}; cannot trigger warm checkpoint.`,
        });
      }

      const state = ensureThreadStateRow({
        threadId: thread.id,
        projectId: thread.projectId,
        providerId: thread.providerId,
        enabled: threadMetaEnabled,
        sourceThreadId: thread.sourceThreadId,
      });

      if (state.pending_checkpoint === 1) {
        throw new experimental_PluginRpcRefusal({
          code: "conflict",
          message: "A checkpoint is already staged for the end of this turn.",
        });
      }

      const queued = await bb.sdk.threads.queuedMessages.list({ threadId });
      if (queued.some(isQueuedWarmCheckpoint)) {
        return {
          mode: "warm_prompt" as const,
          delivery: "queued" as const,
          message: "FreeHand checkpoint is already queued for when the current turn finishes.",
        };
      }

      const sendRes = await bb.sdk.threads.send({
        threadId,
        mode: "queue-if-active",
        originPluginId: bb.pluginId,
        input: [
          {
            type: "text",
            text: WARM_CHECKPOINT_PROMPT,
            mentions: [],
            visibility: "agent-only",
          },
        ],
      });

      if (sendRes.delivery === "sent") {
        db.prepare(
          `UPDATE thread_state
           SET warm_checkpoint_requested = 1,
               last_checkpoint_error = NULL,
               updated_at_ms = ?
           WHERE thread_id = ?`,
        ).run(Date.now(), threadId);
      } else {
        db.prepare(
          `UPDATE thread_state
           SET last_checkpoint_error = NULL,
               updated_at_ms = ?
           WHERE thread_id = ?`,
        ).run(Date.now(), threadId);
      }

      bb.rpc.experimental_invalidate([`freehand:thread:${threadId}`]);

      if (sendRes.delivery === "queued") {
        return {
          mode: "warm_prompt" as const,
          delivery: "queued" as const,
          message: "Queued FreeHand checkpoint for when the current turn finishes.",
        };
      }

      return {
        mode: "warm_prompt" as const,
        delivery: "sent" as const,
        message: "Started FreeHand checkpoint.",
      };
    });
  }

  function forgetWorkingMemorySync(threadId: string): boolean {
    const hadSuperseded = supersededAtSeqByThread.delete(threadId);
    const hadStagedReminder = stagedReminderAtSeqByThread.delete(threadId);
    db.prepare(
      `UPDATE thread_state
       SET active_memory = 0,
           pinned = NULL,
           brief = NULL,
           mechanical_footer = NULL,
           warm_checkpoint_requested = 0,
           pending_checkpoint = 0,
           staged_force = 0,
           staged_pinned = NULL,
           staged_brief = NULL,
           staged_next_step = NULL,
           staged_paused_next_step = NULL,
           staged_at_seq = NULL,
           draft_pinned = NULL,
           draft_brief = NULL,
           draft_at_seq = NULL,
           last_checkpoint_error = NULL,
           updated_at_ms = ?
       WHERE thread_id = ?`,
    ).run(Date.now(), threadId);
    return hadSuperseded || hadStagedReminder;
  }

  async function forgetWorkingMemory(threadId: string): Promise<void> {
    const hadAlert = forgetWorkingMemorySync(threadId);
    await cancelQueuedWarmCheckpoints(threadId);
    if (hadAlert) {
      const updated = getThreadState(db, threadId);
      if (updated) {
        await syncHostSession(updated);
      }
    }
    bb.rpc.experimental_invalidate([`freehand:thread:${threadId}`]);
  }

  function registerAgentTools(): void {
    bb.agents.registerTool({
    name: "freehand_checkpoint",
    description:
      "Save working memory (pinned + brief), reset the live session at turn end, and either auto-start next_step or wait for the user if omitted.",
    experimental_alwaysListed: true,
    presentation: {
      label: {
        pending: "Staging FreeHand checkpoint",
        completed: "Staged FreeHand checkpoint",
      },
    },
    parameters: freehandCheckpointParams,
    async execute(args, { threadId, projectId }) {
      if (isBlackholeRunning) {
        return {
          content: [
            {
              type: "text",
              text: "FreeHand is paused while Blackhole is enabled; checkpoint skipped.",
            },
          ],
          isError: true,
        };
      }

      return withThreadLock(threadId, async () => {
        const { state: synced } = await syncThreadEvents(threadId);
        const state = ensureThreadStateRow({
          threadId,
          projectId: synced.project_id === "unknown" ? "unknown" : projectId,
          configuredTools: 2,
        });

        const stagedPinned = args.pinned !== undefined ? args.pinned : state.pinned;
        const stagedAtSeq = state.last_indexed_seq;
        const draftAtSeq = Math.max(state.applied_at_clear_seq + 1, stagedAtSeq);

        const { liveSubagents } = await classifyActiveBackgroundTasks(threadId, state);
        if (liveSubagents.length > 0 && !args.force) {
          const errText = `Cannot checkpoint while ${liveSubagents.length} background subagent(s) are active (${liveSubagents.map((t) => t.description).join(", ")}). Wait for them to finish first, or pass force: true to abort them and checkpoint now.`;
          db.prepare(
            `UPDATE thread_state
             SET draft_pinned = ?,
                 draft_brief = ?,
                 draft_at_seq = ?,
                 last_checkpoint_error = ?,
                 updated_at_ms = ?
             WHERE thread_id = ?`,
          ).run(stagedPinned, args.brief, draftAtSeq, errText, Date.now(), threadId);
          bb.rpc.experimental_invalidate([`freehand:thread:${threadId}`]);
          return {
            content: [
              {
                type: "text",
                text: errText,
              },
            ],
            isError: true,
          };
        }

        const requestedNextStep = args.next_step?.trim() || null;

        if (
          requestedNextStep !== null &&
          state.last_used_tokens < MIN_AUTO_CONTINUE_TOKENS &&
          state.tool_calls_since_clear < MIN_AUTO_CONTINUE_TOOL_CALLS
        ) {
          const errText = `Auto-continue checkpoint refused: accrue at least ${MIN_AUTO_CONTINUE_TOKENS} tokens or ${MIN_AUTO_CONTINUE_TOOL_CALLS} tool calls since the last clear before passing next_step (current: ${state.last_used_tokens} tokens, ${state.tool_calls_since_clear} tool calls). Omit next_step to yield to the user.`;
          db.prepare(
            `UPDATE thread_state
             SET draft_pinned = ?,
                 draft_brief = ?,
                 draft_at_seq = ?,
                 last_checkpoint_error = ?,
                 updated_at_ms = ?
             WHERE thread_id = ?`,
          ).run(stagedPinned, args.brief, draftAtSeq, errText, Date.now(), threadId);
          bb.rpc.experimental_invalidate([`freehand:thread:${threadId}`]);
          return {
            content: [
              {
                type: "text",
                text: errText,
              },
            ],
            isError: true,
          };
        }

        const hopCapped =
          requestedNextStep !== null &&
          state.auto_continue_chain >= currentSettings.maxAutoCheckpoints;

        const stagedNextStep = hopCapped ? null : requestedNextStep;
        const stagedPausedNextStep = hopCapped ? requestedNextStep : null;

        db.prepare(
          `UPDATE thread_state
           SET pending_checkpoint = 1,
               staged_force = ?,
               staged_pinned = ?,
               staged_brief = ?,
               staged_next_step = ?,
               staged_paused_next_step = ?,
               staged_at_seq = ?,
               draft_pinned = ?,
               draft_brief = ?,
               draft_at_seq = ?,
               last_checkpoint_error = NULL,
               updated_at_ms = ?
           WHERE thread_id = ?`,
        ).run(
          args.force ? 1 : 0,
          stagedPinned,
          args.brief,
          stagedNextStep,
          stagedPausedNextStep,
          stagedAtSeq,
          stagedPinned,
          args.brief,
          draftAtSeq,
          Date.now(),
          threadId,
        );

        const hadSuperseded = supersededAtSeqByThread.delete(threadId);
        const hadStagedReminder = stagedReminderAtSeqByThread.delete(threadId);
        if (hadSuperseded || hadStagedReminder) {
          const stagedRow = getThreadState(db, threadId);
          if (stagedRow) {
            await syncHostSession(stagedRow);
          }
        }

        bb.rpc.experimental_invalidate([`freehand:thread:${threadId}`]);
        const nextCpNum = state.checkpoint_count + 1;
        const blockers = await inspectActiveTurnBlockers(threadId);
        const notes: string[] = [];
        if (blockers.pendingQueuedInputs > 0) {
          notes.push(
            `Note: ${blockers.pendingQueuedInputs} queued message(s) are already waiting in this turn and may wake you before the session resets; if woken, absorb them and re-call freehand_checkpoint immediately instead of starting new work.`,
          );
        }
        if (blockers.openCommands.length > 0) {
          const preview = blockers.openCommands.slice(0, 2).join("; ");
          const extra =
            blockers.openCommands.length > 2
              ? ` (+${blockers.openCommands.length - 2} more)`
              : "";
          notes.push(
            `Note: ${blockers.openCommands.length} background command(s) are still running (${preview}${extra}) and may hold this turn open until completion; if woken, finish promptly or re-call freehand_checkpoint.`,
          );
        }
        const blockerSuffix = notes.length > 0 ? `\n\n${notes.join("\n")}` : "";

        if (hopCapped) {
          return `Checkpoint #${nextCpNum} staged (unattended hop limit ${currentSettings.maxAutoCheckpoints} reached; planned next_step saved to footer and paused for user confirmation). Summarize status for the user and finish this turn now with no further tool calls.${blockerSuffix}`;
        }

        if (stagedNextStep) {
          return `Checkpoint #${nextCpNum} staged with auto-continue. Finish this turn now with a short status line and make no further tool calls; BB will clear the session and start your next_step automatically.${blockerSuffix}`;
        }

        return `Checkpoint #${nextCpNum} staged. Finish your response to the user normally and make no further tool calls; BB will clear the session once this turn ends.${blockerSuffix}`;
      });
    },
  });

  bb.agents.registerTool({
    name: "freehand_recall",
    description:
      "Search or read verbatim pre-checkpoint events, diffs, touched files, and earlier checkpoints from the thread archive.",
    experimental_alwaysListed: true,
    presentation: {
      label: {
        pending: "Searching FreeHand archive",
        completed: "Searched FreeHand archive",
      },
    },
    parameters: freehandRecallParams,
    async execute(args, { threadId, projectId }) {
      const state = await withThreadLock(threadId, async () => {
        const { state: synced } = await syncThreadEvents(threadId);
        const nextConfiguredTools: 1 | 2 = synced.configured_tools === 2 ? 2 : 1;
        const updated = ensureThreadStateRow({
          threadId,
          projectId: synced.project_id === "unknown" ? "unknown" : projectId,
          configuredTools: nextConfiguredTools,
        });
        if (synced.configured_tools !== updated.configured_tools) {
          bb.rpc.experimental_invalidate([`freehand:thread:${threadId}`]);
        }
        return updated;
      });

      let meterSuffix = "";
      if (!currentSettings.passiveMeterHooks) {
        const effectiveCeiling =
          computeEffectiveCeilingTokens(
            state.provider_id,
            state.context_window_tokens,
            state.auto_compact_tokens,
          ) ??
          state.context_window_tokens ??
          0;
        const meter = formatMeterLine({
          step: Math.max(1, state.tool_calls_since_clear),
          usedTokens: state.last_used_tokens,
          effectiveCeilingTokens: effectiveCeiling,
          modelContextWindow: state.context_window_tokens ?? effectiveCeiling,
          cachedInputTokens: state.last_cached_tokens,
          checkpointCount: state.checkpoint_count,
          elapsedMs:
            state.turn_started_at_ms > 0 ? Date.now() - state.turn_started_at_ms : 0,
          canCheckpoint: canCheckpointForState(state),
          checkpointThreshold: currentSettings.checkpointThreshold,
          stagedAtSeq:
            state.pending_checkpoint === 1
              ? (stagedReminderAtSeqByThread.get(threadId) ?? null)
              : null,
          supersededAtSeq: supersededAtSeqByThread.get(threadId) ?? null,
        });
        meterSuffix = `\n\n${meter}`;
      }

      const bodyBudget = Math.max(500, RECALL_MAX_CHARS - meterSuffix.length);
      const output = runRecallQuery(db, threadId, args.query, args.offset ?? 0, bodyBudget, {
        archiveCutoffSeq: state.applied_at_clear_seq,
      });
      return `${output}${meterSuffix}`;
    },
  });
  }

  function registerSessionConfiguration(): void {
    bb.agents.configure((ctx) => {
    const previous = getThreadState(db, ctx.thread.id);

    if (isBlackholeRunning) {
      if (previous && previous.configured_tools !== 0) {
        db.prepare(
          `UPDATE thread_state SET configured_tools = 0, updated_at_ms = ? WHERE thread_id = ?`,
        ).run(Date.now(), ctx.thread.id);
        bb.rpc.experimental_invalidate([`freehand:thread:${ctx.thread.id}`]);
      }
      return { tools: [], skills: [] };
    }

    const metaEnabled =
      typeof ctx.pluginMetadata.enabled === "boolean"
        ? ctx.pluginMetadata.enabled
        : undefined;

    const effectiveEnabled =
      metaEnabled ?? (previous ? previous.enabled === 1 : currentSettings.enabledByDefault);

    if (!effectiveEnabled) {
      if (previous && (previous.configured_tools !== 0 || previous.enabled !== 0)) {
        db.prepare(
          `UPDATE thread_state SET enabled = 0, configured_tools = 0, updated_at_ms = ? WHERE thread_id = ?`,
        ).run(Date.now(), ctx.thread.id);
        bb.rpc.experimental_invalidate([`freehand:thread:${ctx.thread.id}`]);
      }
      return { tools: [], skills: [] };
    }

    const isSideChat =
      ctx.origin.kind === "fork" && ctx.origin.pluginId === "side-chat";
    const isSmallModel =
      !currentSettings.allowSmallModels &&
      typeof ctx.provider.model === "string" &&
      SMALL_MODEL_RE.test(ctx.provider.model);
    const nextConfiguredTools: 1 | 2 = isSideChat || isSmallModel ? 1 : 2;

    const state = ensureThreadStateRow({
      threadId: ctx.thread.id,
      projectId: ctx.project.id,
      hostId: ctx.host?.id ?? null,
      providerId: ctx.provider.id,
      model: ctx.provider.model,
      enabled: true,
      configuredTools: nextConfiguredTools,
      sourceThreadId: ctx.thread.sourceThreadId,
    });

    if (
      !previous ||
      previous.configured_tools !== state.configured_tools ||
      previous.active_memory !== state.active_memory ||
      previous.checkpoint_count !== state.checkpoint_count
    ) {
      bb.rpc.experimental_invalidate([`freehand:thread:${ctx.thread.id}`]);
    }
    if (
      previous &&
      previous.configured_tools !== state.configured_tools &&
      state.root_provider_thread_id &&
      state.host_id
    ) {
      void syncHostSession(state);
    }

    if (isSideChat || isSmallModel) {
      const readOnlyMemory = buildConfiguredInstructions({
        includeContract: false,
        activeMemory: state.active_memory === 1,
        checkpointCount: state.checkpoint_count,
        pinned: state.pinned,
        brief: state.brief,
        mechanicalFooter: state.mechanical_footer,
      });
      return {
        tools: ["freehand_recall"],
        skills: [],
        ...(readOnlyMemory ? { instructions: readOnlyMemory } : {}),
      };
    }

    const instructions = buildConfiguredInstructions({
      includeContract: true,
      checkpointThreshold: currentSettings.checkpointThreshold,
      activeMemory: state.active_memory === 1,
      checkpointCount: state.checkpoint_count,
      pinned: state.pinned,
      brief: state.brief,
      mechanicalFooter: state.mechanical_footer,
    });

    return {
      tools: ["freehand_checkpoint", "freehand_recall"],
      skills: ["freehand"],
      instructions,
    };
  });
  }

  function registerDispatchHook(): void {
    bb.experimental_hooks.on("message.dispatch", (ctx) => {
    if (isBlackholeRunning) {
      return { action: "proceed" };
    }

    const state = getThreadState(db, ctx.thread.id);
    if (state?.pending_checkpoint === 1) {
      return {
        action: "wait",
        reason: "Applying FreeHand checkpoint…",
      };
    }

    const isWarmCheckpointDispatch =
      (ctx.originPluginId === bb.pluginId &&
        isWarmCheckpointBlocks(ctx.input.blocks)) ||
      ctx.queuedMessages.some(isQueuedWarmCheckpoint);

    if (ctx.initiator === "user" && state) {
      db.prepare(
        `UPDATE thread_state
         SET auto_continue_chain = 0,
             overflow_recovered_since_idle = 0,
             last_error_category = NULL,
             updated_at_ms = ?
         WHERE thread_id = ?`,
      ).run(Date.now(), ctx.thread.id);
    }

    if (isWarmCheckpointDispatch) {
      ensureThreadStateRow({
        threadId: ctx.thread.id,
        projectId: ctx.project.id,
        hostId: ctx.host?.id ?? null,
        providerId: ctx.thread.providerId,
        sourceThreadId: ctx.thread.sourceThreadId,
      });
      db.prepare(
        `UPDATE thread_state
         SET warm_checkpoint_requested = 1,
             updated_at_ms = ?
         WHERE thread_id = ?`,
      ).run(Date.now(), ctx.thread.id);
      bb.rpc.experimental_invalidate([`freehand:thread:${ctx.thread.id}`]);
    }

    return { action: "proceed" };
  });
  }

  function registerLifecycleEvents(): void {
    bb.events.on("thread.created", ({ thread }) => {
    if (isBlackholeRunning || !thread.sourceThreadId) return;
    ensureThreadStateRow({
      threadId: thread.id,
      projectId: thread.projectId,
      providerId: thread.providerId,
      sourceThreadId: thread.sourceThreadId,
    });
    bb.rpc.experimental_invalidate([`freehand:thread:${thread.id}`]);
  });

  bb.events.on("experimental_thread.events", async ({ thread }) => {
    if (isBlackholeRunning) return;
    await withThreadLock(thread.id, async () => {
      await syncThreadEvents(thread.id, thread);
    });
  });

  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    if (isBlackholeRunning) return;

    await withThreadLock(thread.id, async () => {
      const preSyncLastIndexedSeq = getThreadState(db, thread.id)?.last_indexed_seq ?? 0;
      const { state: syncedState, newEvents } = await syncThreadEvents(thread.id, thread);

      db.prepare(
        `UPDATE thread_state
         SET overflow_recovered_since_idle = 0,
             last_error_category = NULL,
             updated_at_ms = ?
         WHERE thread_id = ?`,
      ).run(Date.now(), thread.id);

      const state = getThreadState(db, thread.id) ?? syncedState;
      const hadSuperseded = supersededAtSeqByThread.delete(thread.id);
      const hadStagedReminder = stagedReminderAtSeqByThread.delete(thread.id);
      if (state.pending_checkpoint !== 1 || !state.staged_brief) {
        if (state.warm_checkpoint_requested === 1) {
          const fallbackErr =
            state.last_checkpoint_error ??
            "Warm checkpoint turn finished without calling freehand_checkpoint.";
          db.prepare(
            `UPDATE thread_state
             SET warm_checkpoint_requested = 0,
                 last_checkpoint_error = ?,
                 updated_at_ms = ?
             WHERE thread_id = ?`,
          ).run(fallbackErr, Date.now(), thread.id);
        }
        if (hadSuperseded || hadStagedReminder) {
          const clearedState = getThreadState(db, thread.id) ?? state;
          await syncHostSession(clearedState);
        }
        bb.rpc.experimental_invalidate([`freehand:thread:${thread.id}`]);
        return;
      }

      const stagedAtSeq = state.staged_at_seq ?? 0;

      const postStageEvents =
        stagedAtSeq >= preSyncLastIndexedSeq
          ? newEvents.filter((ev) => ev.seq > stagedAtSeq)
          : await listThreadEventsAfter(bb, thread.id, stagedAtSeq);

      const hasPostStageSteer = postStageEvents.some(
        (ev) =>
          ev.type === "turn/input/accepted" &&
          !hasParentToolCallId(ev.data) &&
          (!state.root_provider_thread_id ||
            !ev.data.providerThreadId ||
            ev.data.providerThreadId === state.root_provider_thread_id),
      );
      const hasPostStageInterrupt = postStageEvents.some(
        (ev) => ev.type === "system/thread/interrupted",
      );

      const { liveSubagents, carriedCommands } = await classifyActiveBackgroundTasks(
        thread.id,
        state,
      );
      const hasBlockingSubagents = state.staged_force !== 1 && liveSubagents.length > 0;

      if (hasPostStageSteer || hasPostStageInterrupt || hasBlockingSubagents) {
        const abortReason = hasPostStageInterrupt
          ? "Staged checkpoint cancelled because the turn was interrupted."
          : hasPostStageSteer
            ? "Staged checkpoint skipped because a follow-up message arrived before turn end."
            : `Staged checkpoint skipped because ${liveSubagents.length} background subagent(s) were still active (${liveSubagents.map((t) => t.description).join(", ")}).`;
        clearStagedCheckpoint(db, thread.id, abortReason);
        if (hadSuperseded || hadStagedReminder) {
          const clearedState = getThreadState(db, thread.id) ?? state;
          await syncHostSession(clearedState);
        }
        await bb.experimental_hooks.recheck("message.dispatch");
        bb.rpc.experimental_invalidate([`freehand:thread:${thread.id}`]);
        return;
      }

      const tokensBefore = state.last_used_tokens;
      const maxPostStageSeq = postStageEvents[postStageEvents.length - 1]?.seq ?? stagedAtSeq;
      const idleSeq = Math.max(state.last_indexed_seq, maxPostStageSeq);
      const lastAssistantRow = db
        .prepare(
          `SELECT seq FROM recall_entries
           WHERE thread_id = ? AND kind = 'assistant'
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(thread.id) as { seq: number } | undefined;

      const remainingQueued = await cancelQueuedWarmCheckpoints(thread.id);

      try {
        await bb.sdk.threads.clearContext({ threadId: thread.id });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        bb.log.warn(`clearContext failed on thread.idle for ${thread.id}: ${msg}`);
        clearStagedCheckpoint(
          db,
          thread.id,
          `Failed to clear session context: ${msg}`,
        );
        if (hadSuperseded || hadStagedReminder) {
          const clearedState = getThreadState(db, thread.id) ?? state;
          await syncHostSession(clearedState);
        }
        await bb.experimental_hooks.recheck("message.dispatch");
        bb.rpc.experimental_invalidate([`freehand:thread:${thread.id}`]);
        return;
      }
      const clearSeq = await findLatestClearSeq(thread.id, idleSeq);

      const hasQueued = remainingQueued.length > 0;
      const nextStepToSend =
        !hasQueued && state.staged_next_step && state.staged_next_step.trim().length > 0
          ? state.staged_next_step.trim()
          : null;
      const willAutoContinue = nextStepToSend !== null;
      const pausedNextStep = hasQueued
        ? state.staged_next_step ?? state.staged_paused_next_step
        : state.staged_paused_next_step;

      const nextCpNumber = state.checkpoint_count + 1;
      const footer = compileMechanicalFooter({
        db,
        threadId: thread.id,
        stagedAtSeq,
        idleSeq,
        checkpointCount: nextCpNumber,
        willAutoContinue,
        lastAssistantText,
        lastAssistantSeq: lastAssistantRow?.seq ?? null,
        pausedNextStep,
        carriedBackgroundCommands: carriedCommands,
        abortedSubagents:
          state.staged_force === 1 ? liveSubagents.map((t) => t.description) : [],
      });

      const now = Date.now();
      const nextAutoChain = willAutoContinue
        ? state.auto_continue_chain + 1
        : state.auto_continue_chain;

      const triggerKind: CheckpointRow["trigger_kind"] =
        state.warm_checkpoint_requested === 1 ? "user_warm" : "agent";

      const commitTx = db.transaction(() => {
        db.prepare(
          `INSERT INTO checkpoints (
             thread_id, cp_number, created_at_ms, staged_at_seq, clear_seq,
             tokens_before, pinned, brief, mechanical_footer, next_step, trigger_kind
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          thread.id,
          nextCpNumber,
          now,
          stagedAtSeq,
          clearSeq,
          tokensBefore,
          state.staged_pinned,
          state.staged_brief,
          footer,
          nextStepToSend,
          triggerKind,
        );

        db.prepare(
          `UPDATE thread_state
           SET active_memory = 1,
               pinned = ?,
               brief = ?,
               mechanical_footer = ?,
               checkpoint_count = ?,
               applied_at_clear_seq = ?,
               last_session_boundary_seq = MAX(last_session_boundary_seq, ?),
               last_indexed_seq = MAX(last_indexed_seq, ?),
               auto_continue_chain = ?,
               warm_checkpoint_requested = 0,
               pending_checkpoint = 0,
               staged_force = 0,
               staged_pinned = NULL,
               staged_brief = NULL,
               staged_next_step = NULL,
               staged_paused_next_step = NULL,
               staged_at_seq = NULL,
               draft_pinned = NULL,
               draft_brief = NULL,
               draft_at_seq = NULL,
               last_checkpoint_error = NULL,
               tool_calls_since_clear = 0,
               last_used_tokens = 0,
               last_cached_tokens = 0,
               has_context_window_usage = 0,
               updated_at_ms = ?
           WHERE thread_id = ?`,
        ).run(
          state.staged_pinned,
          state.staged_brief,
          footer,
          nextCpNumber,
          clearSeq,
          clearSeq,
          clearSeq,
          nextAutoChain,
          now,
          thread.id,
        );
      });
      commitTx();

      const updatedState = getThreadState(db, thread.id)!;
      await syncHostSession(updatedState);

      await bb.experimental_hooks.recheck("message.dispatch");

      if (nextStepToSend) {
        try {
          await bb.sdk.threads.send({
            threadId: thread.id,
            mode: "start",
            input: [{ type: "text", text: nextStepToSend, mentions: [] }],
          });
        } catch (err) {
          if (err instanceof experimental_BbHttpError && err.status === 409) {
            bb.log.info(
              `Skipped auto-continue for ${thread.id} because another turn started first.`,
            );
          } else {
            bb.log.warn(
              `Auto-continue send failed for ${thread.id}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }

      bb.rpc.experimental_invalidate([`freehand:thread:${thread.id}`]);
    });
  });

  bb.events.on("experimental_thread.settled", async (event) => {
    switch (event.outcome) {
      case "completed":
        return;
      case "failed":
      case "cancelled":
      case "archived":
      case "deleted": {
        await withThreadLock(event.thread.id, async () => {
          const hadSuperseded = supersededAtSeqByThread.delete(event.thread.id);
          const hadStagedReminder = stagedReminderAtSeqByThread.delete(event.thread.id);
          const state = getThreadState(db, event.thread.id);
          if (!state) return;
          if (state.pending_checkpoint !== 1) {
            if (hadSuperseded || hadStagedReminder) {
              await syncHostSession(state);
            }
            return;
          }
          clearStagedCheckpoint(
            db,
            event.thread.id,
            `Staged checkpoint dropped because the turn ${event.outcome}.`,
          );
          const clearedRow = getThreadState(db, event.thread.id);
          if (clearedRow) {
            await syncHostSession(clearedRow);
          }
          await bb.experimental_hooks.recheck("message.dispatch");
          bb.rpc.experimental_invalidate([`freehand:thread:${event.thread.id}`]);
        });
        return;
      }
    }
  });

  bb.events.on("turn.failed", async (event) => {
    if (isBlackholeRunning) return;

    await withThreadLock(event.threadId, async () => {
      const existing = getThreadState(db, event.threadId);
      const category = event.errorInfo?.category ?? null;
      if (existing) {
        db.prepare(
          `UPDATE thread_state SET last_error_category = ?, updated_at_ms = ? WHERE thread_id = ?`,
        ).run(category, Date.now(), event.threadId);
      }

      if (
        category !== "context-window-exceeded" ||
        event.originPluginId === bb.pluginId
      ) {
        bb.rpc.experimental_invalidate([`freehand:thread:${event.threadId}`]);
        return;
      }

      const threadMetaEnabled = await getThreadMetadataEnabled(event.threadId);
      let state = getThreadState(db, event.threadId);
      if (!state) {
        try {
          const thread = await bb.sdk.threads.get({ threadId: event.threadId });
          const envInfo = await resolveEnvironmentInfo(thread.environmentId);
          state = ensureThreadStateRow({
            threadId: thread.id,
            projectId: thread.projectId,
            hostId: envInfo.hostId,
            providerId: thread.providerId,
            enabled: threadMetaEnabled,
            sourceThreadId: thread.sourceThreadId,
          });
        } catch {
          state = ensureThreadStateRow({
            threadId: event.threadId,
            projectId: "unknown",
            enabled: threadMetaEnabled,
          });
        }
      } else if (
        threadMetaEnabled !== undefined &&
        state.enabled !== (threadMetaEnabled ? 1 : 0)
      ) {
        db.prepare(
          `UPDATE thread_state SET enabled = ?, updated_at_ms = ? WHERE thread_id = ?`,
        ).run(threadMetaEnabled ? 1 : 0, Date.now(), event.threadId);
        state = getThreadState(db, event.threadId)!;
      }

      if (state.enabled !== 1 || state.overflow_recovered_since_idle !== 0) {
        bb.rpc.experimental_invalidate([`freehand:thread:${event.threadId}`]);
        return;
      }

      // Single-attempt guard committed before clearing so an oversized prompt cannot loop.
      db.prepare(
        `UPDATE thread_state
         SET overflow_recovered_since_idle = 1,
             last_error_category = ?,
             updated_at_ms = ?
         WHERE thread_id = ?`,
      ).run(category, Date.now(), event.threadId);

      await performMechanicalOverflowRecovery(event.threadId, event.requestId);
    });
  });

  bb.events.on("thread.deleted", async ({ thread }) => {
    await withThreadLock(thread.id, async () => {
      supersededAtSeqByThread.delete(thread.id);
      stagedReminderAtSeqByThread.delete(thread.id);
      const state = getThreadState(db, thread.id);
      const deleteTx = db.transaction(() => {
        db.prepare(`DELETE FROM bg_tasks WHERE thread_id = ?`).run(thread.id);
        db.prepare(`DELETE FROM recall_entries WHERE thread_id = ?`).run(thread.id);
        db.prepare(`DELETE FROM checkpoints WHERE thread_id = ?`).run(thread.id);
        db.prepare(`DELETE FROM thread_state WHERE thread_id = ?`).run(thread.id);
      });
      deleteTx();

      if (state?.host_id && state.root_provider_thread_id) {
        const stillShared = db
          .prepare(
            `SELECT 1 FROM thread_state WHERE root_provider_thread_id = ? LIMIT 1`,
          )
          .get(state.root_provider_thread_id);
        if (!stillShared) {
          void hostClient
            .call(
              "deleteSession",
              { providerThreadId: state.root_provider_thread_id },
              { hostId: state.host_id },
            )
            .catch((err) => {
              // Offline hosts are swept by the 7-day TTL pass during syncHooks.
              bb.log.debug(
                `deleteSession skipped for ${thread.id}: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
        }
      }
      bb.rpc.experimental_invalidate([`freehand:thread:${thread.id}`]);
    });
  });
  }

  function registerAppRpc(): void {
    bb.rpc.register(appRpcContract, {
    async getThreadState({ threadId }) {
      return buildThreadInspectorState(threadId);
    },
    async triggerCheckpoint({ threadId, recover }) {
      const res = await triggerWarmOrRecoverCheckpoint(threadId, Boolean(recover));
      return { ok: true as const, ...res };
    },
    async forgetWorkingMemory({ threadId }) {
      await withThreadLock(threadId, () => forgetWorkingMemory(threadId));
      return { ok: true as const };
    },
    async setThreadEnabled({ threadId, enabled }) {
      await withThreadLock(threadId, async () => {
        await bb.sdk.threads.updatePluginMetadata({
          threadId,
          set: { enabled },
        });
        const existing = getThreadState(db, threadId);
        if (existing) {
          db.prepare(
            `UPDATE thread_state SET enabled = ?, updated_at_ms = ? WHERE thread_id = ?`,
          ).run(enabled ? 1 : 0, Date.now(), threadId);
        }
        if (!enabled) {
          await cancelQueuedWarmCheckpoints(threadId);
        }
        bb.rpc.experimental_invalidate([`freehand:thread:${threadId}`]);
      });
      return { ok: true as const, enabled };
    },
  });
  }

  function registerCli(): void {
    bb.cli.register(
    defineCli({
      name: "freehand",
      summary:
        "Inspect FreeHand context meter, working-memory checkpoints, recall archive, and CLI meter hooks.",
      commands: {
        status: cliCommand({
          summary: "Show context usage, effective ceiling, cache %, active CP #, host hooks, and Blackhole state.",
          aliases: ["meter"],
          positionals: [
            {
              name: "thread",
              description: "Thread ID (defaults to current thread).",
              required: false,
            },
          ],
          options: {
            json: {
              type: "boolean",
              description: "Output machine-readable JSON.",
            },
          },
          async run(input, ctx) {
            const threadId = input.positionals.thread ?? ctx.threadId;

            type HostHookStatusRow = {
              hostId: string;
              name: string;
              hookFileExists: boolean;
              agyInstalled: boolean;
              claudeInstalled: boolean;
              codexInstalled: boolean;
              piInstalled: boolean;
              ompInstalled: boolean;
            };

            const collectHostHooks = async (): Promise<HostHookStatusRow[]> => {
              try {
                const hosts = await bb.sdk.hosts.list();
                const connected = hosts.filter((h) => h.status === "connected");
                const rows = await Promise.all(
                  connected.map(async (host): Promise<HostHookStatusRow | null> => {
                    try {
                      const dirs = await resolveProfileDirsForHost(host.id);
                      const st = await hostClient.call("getHooksStatus", dirs, {
                        hostId: host.id,
                      });
                      return {
                        hostId: host.id,
                        name: host.name,
                        hookFileExists: st.hookFileExists,
                        agyInstalled: st.agyInstalled,
                        claudeInstalled: st.claudeInstalled,
                        codexInstalled: st.codexInstalled,
                        piInstalled: st.piInstalled,
                        ompInstalled: st.ompInstalled,
                      };
                    } catch (err) {
                      bb.log.debug(
                        `Skipping hooks status for host ${host.id}: ${err instanceof Error ? err.message : String(err)}`,
                      );
                      return null;
                    }
                  }),
                );
                return rows.filter((r): r is HostHookStatusRow => r !== null);
              } catch (err) {
                bb.log.debug(
                  `hosts.list unavailable during status check: ${err instanceof Error ? err.message : String(err)}`,
                );
                return [];
              }
            };

            const collectThreadState = async (): Promise<ThreadInspectorState | null> => {
              if (!threadId) return null;
              await withThreadLock(threadId, () => syncThreadEvents(threadId));
              return buildThreadInspectorState(threadId);
            };

            const [, hostHooks, threadState] = await Promise.all([
              refreshBlackholeState(),
              collectHostHooks(),
              collectThreadState(),
            ]);

            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify(
                  {
                    isBlackholeRunning,
                    passiveMeterHooks: currentSettings.passiveMeterHooks,
                    meterStepInterval: currentSettings.meterStepInterval,
                    checkpointThreshold: currentSettings.checkpointThreshold,
                    thread: threadState,
                    hosts: hostHooks,
                  },
                  null,
                  2,
                ),
              };
            }

            const lines: string[] = [];
            if (isBlackholeRunning) {
              lines.push(
                "Status: PAUSED (Blackhole plugin is enabled; disable Blackhole to activate FreeHand)",
              );
            } else {
              lines.push(
                `Status: active | cue threshold: ${currentSettings.checkpointThreshold}`,
              );
            }

            if (threadState) {
              const ctxText = threadState.effectiveCeilingTokens
                ? formatContextSummary(
                    threadState.lastUsedTokens,
                    threadState.effectiveCeilingTokens,
                    threadState.contextWindowTokens ?? threadState.effectiveCeilingTokens,
                  )
                : `${formatCompactTokens(threadState.lastUsedTokens)} / unknown`;
              const cachePct = computeCachePercent(
                threadState.lastCachedTokens,
                threadState.lastUsedTokens,
              );
              lines.push(`Thread: ${threadState.threadId} (${threadState.enabled ? "enabled" : "disabled"})`);
              if (threadState.enabled && !isBlackholeRunning) {
                const toolsText =
                  threadState.sessionToolsState === "attached"
                    ? "attached (freehand_checkpoint + freehand_recall)"
                    : threadState.sessionToolsState === "read_only"
                      ? "read-only (freehand_recall only)"
                      : threadState.sessionToolsState === "unattached"
                        ? "NOT attached to current provider session (stop & resume thread, or clear context, to attach)"
                        : "pending (will attach when session starts)";
                lines.push(`Session tools: ${toolsText}`);
              }
              lines.push(`Context: ${ctxText} | cached ${cachePct}%`);
              lines.push(
                `Working memory: CP #${threadState.checkpointCount} (${threadState.activeMemory ? "active" : "none"}${threadState.pendingCheckpoint ? ", checkpoint staged" : threadState.queuedWarmCheckpoint ? ", checkpoint queued" : ""})`,
              );
              if (threadState.lastCheckpointError) {
                lines.push(`Last checkpoint note: ${threadState.lastCheckpointError}`);
              }
            } else {
              lines.push("Thread: none (pass a thread ID or run inside a thread)");
            }

            if (hostHooks.length > 0) {
              let needsHookRepair = false;
              for (const h of hostHooks) {
                if (
                  currentSettings.passiveMeterHooks &&
                  (!h.hookFileExists || !h.agyInstalled || !h.claudeInstalled || !h.codexInstalled)
                ) {
                  needsHookRepair = true;
                }
                lines.push(
                  `Host ${h.name} (${h.hostId}): hook=${h.hookFileExists ? "ready" : "missing"} agy=${h.agyInstalled ? "on" : "off"} claude=${h.claudeInstalled ? "on" : "off"} codex=${h.codexInstalled ? "on" : "off"} pi=${h.piInstalled ? "on" : "off"} omp=${h.ompInstalled ? "on" : "off"}`,
                );
              }
              if (needsHookRepair) {
                lines.push("Hint: run `bb freehand hooks sync` to install or repair host meter hooks.");
              }
            }

            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),

        checkpoint: cliCommand({
          summary:
            "Trigger or queue an agent-only warm checkpoint, or run immediate mechanical recovery with --recover.",
          positionals: [
            {
              name: "thread",
              description: "Thread ID (defaults to current thread).",
              required: false,
            },
          ],
          options: {
            recover: {
              type: "boolean",
              description: "Run immediate mechanical overflow recovery and clear context.",
            },
          },
          async run(input, ctx) {
            const threadId = input.positionals.thread ?? ctx.threadId;
            if (!threadId) {
              throw new PluginCliError("No thread ID specified.", {
                code: "missing_thread",
                hint: "Pass a thread ID: `bb freehand checkpoint <thread-id>`.",
              });
            }
            const res = await triggerWarmOrRecoverCheckpoint(
              threadId,
              input.options.recover,
            );
            return { exitCode: 0, stdout: res.message };
          },
        }),

        brief: cliCommand({
          summary: "Print the active working memory (pinned + brief + footer), or drop it with --reset.",
          positionals: [
            {
              name: "thread",
              description: "Thread ID (defaults to current thread).",
              required: false,
            },
          ],
          options: {
            reset: {
              type: "boolean",
              description: "Drop active working memory while retaining checkpoints in recall.",
            },
          },
          async run(input, ctx) {
            const threadId = input.positionals.thread ?? ctx.threadId;
            if (!threadId) {
              throw new PluginCliError("No thread ID specified.", {
                code: "missing_thread",
                hint: "Pass a thread ID: `bb freehand brief <thread-id>`.",
              });
            }
            if (input.options.reset) {
              await withThreadLock(threadId, () => forgetWorkingMemory(threadId));
              return {
                exitCode: 0,
                stdout: `Cleared active working memory for ${threadId} (archive preserved).`,
              };
            }

            const state = await buildThreadInspectorState(threadId);
            if (!state.activeMemory) {
              return {
                exitCode: 0,
                stdout: `No active working memory for ${threadId} (CP #${state.checkpointCount}).`,
              };
            }
            const text = buildConfiguredInstructions({
              includeContract: false,
              activeMemory: true,
              checkpointCount: state.checkpointCount,
              pinned: state.pinned,
              brief: state.brief,
              mechanicalFooter: state.mechanicalFooter,
            });
            return { exitCode: 0, stdout: text };
          },
        }),

        recall: cliCommand({
          summary: "Query the thread's FTS5 / #seq / checkpoint:K recall archive.",
          positionals: [
            {
              name: "query",
              description:
                'Query: "#142", "#140..150", "checkpoint[:K]", "mode:touched [path]", "mode:diff <terms>", "/regex/", or FTS5 terms.',
              required: true,
            },
          ],
          options: {
            thread: {
              type: "string",
              description: "Thread ID (defaults to current thread).",
            },
            offset: {
              type: "integer",
              min: 0,
              max: 1_000_000,
              default: 0,
              description: "Character or result offset for paging.",
            },
          },
          async run(input, ctx) {
            const threadId = input.options.thread ?? ctx.threadId;
            if (!threadId) {
              throw new PluginCliError("No thread ID specified.", {
                code: "missing_thread",
                hint: "Pass `--thread <thread-id>`.",
              });
            }
            const { state } = await withThreadLock(threadId, () => syncThreadEvents(threadId));
            const out = runRecallQuery(
              db,
              threadId,
              input.positionals.query,
              input.options.offset,
              RECALL_MAX_CHARS,
              { archiveCutoffSeq: state.applied_at_clear_seq },
            );
            return { exitCode: 0, stdout: out };
          },
        }),

        hooks: cliCommand({
          summary: "Reconcile or remove CLI meter hooks across connected hosts.",
          positionals: [
            {
              name: "action",
              description: '"sync" (default) or "uninstall".',
              required: false,
            },
          ],
          async run(input) {
            const action = (input.positionals.action ?? "sync").toLowerCase();
            if (action !== "sync" && action !== "uninstall") {
              throw new PluginCliError(`Unknown hooks action "${action}".`, {
                code: "invalid_action",
                hint: 'Use `bb freehand hooks sync` or `bb freehand hooks uninstall`.',
              });
            }
            const enabled =
              action === "uninstall" ? false : currentSettings.passiveMeterHooks;
            const results = await syncHooksAllHosts(enabled);
            if (results.length === 0) {
              return { exitCode: 0, stdout: "No connected hosts found." };
            }
            const lines = results.map((r) =>
              r.ok
                ? `${r.hostId}: ${enabled ? "synced" : "uninstalled"} (${r.hookPath})`
                : `${r.hostId}: failed (${r.error})`,
            );
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),
      },
    }),
  );
  }

  function registerSettingsAndStartup(): void {
    settings.onChange((next, prev) => {
      currentSettings = next;
      if (next.passiveMeterHooks !== prev.passiveMeterHooks) {
        void syncHooksAllHosts(next.passiveMeterHooks).catch((err) => {
          bb.log.warn(
            `Failed to reconcile hooks on settings change: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
      if (
        next.checkpointThreshold !== prev.checkpointThreshold ||
        next.meterStepInterval !== prev.meterStepInterval
      ) {
        void refreshRecentHostSessions();
      }
      bb.rpc.experimental_invalidate(["freehand:global"]);
    });

    bb.background.service("startup-reconcile", {
      async start(signal) {
        if (signal.aborted) return;
        await refreshBlackholeState();
        if (signal.aborted) return;

        const unsubSystem = bb.sdk.subscribe({
          event: "system:changed",
          callback: (ev) => {
            envProfileScanGen += 1;
            envProfileDirsCache = null;
            envProfileDirsInflight = null;
            if (ev.changes.includes("plugins-changed")) {
              void refreshBlackholeState();
            }
          },
        });
        sdkUnsubscribers.push(unsubSystem);

        const unsubProject = bb.sdk.subscribe({
          event: "project:changed",
          callback: () => {
            envProfileScanGen += 1;
            envProfileDirsCache = null;
            envProfileDirsInflight = null;
          },
        });
        sdkUnsubscribers.push(unsubProject);

        const unsubEnvironment = bb.sdk.subscribe({
          event: "environment:changed",
          callback: (ev) => {
            if (ev.id) {
              envCache.delete(ev.id);
            } else {
              envCache.clear();
            }
          },
        });
        sdkUnsubscribers.push(unsubEnvironment);

        const unsubHost = bb.sdk.subscribe({
          event: "host:changed",
          callback: (ev) => {
            if (ev.changes.includes("host-connected") && ev.id) {
              void syncHooksForHost(ev.id, currentSettings.passiveMeterHooks).catch((err) => {
                bb.log.warn(
                  `Failed to sync hooks on host reconnect (${ev.id}): ${err instanceof Error ? err.message : String(err)}`,
                );
              });
            }
          },
        });
        sdkUnsubscribers.push(unsubHost);

        if (!signal.aborted) {
          try {
            await syncHooksAllHosts(currentSettings.passiveMeterHooks);
          } catch (err) {
            bb.log.warn(
              `Startup hook reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      },
    });

    // Only tear down server-side realtime listeners; never uninstall CLI hooks on reload/shutdown.
    bb.onDispose(() => {
      while (sdkUnsubscribers.length > 0) {
        const unsub = sdkUnsubscribers.pop();
        try {
          unsub?.();
        } catch (err) {
          bb.log.debug(
            `Subscription teardown error ignored: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    });
  }

  registerAgentTools();
  registerSessionConfiguration();
  registerDispatchHook();
  registerLifecycleEvents();
  registerAppRpc();
  registerCli();
  registerSettingsAndStartup();

  await refreshBlackholeState();
}
