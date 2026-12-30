import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const ANTIGRAVITY_AUTO_COMPACT_CEILING = 512_000;
export const DEFAULT_CHECKPOINT_THRESHOLD = "400k";
export const DEFAULT_CHECKPOINT_TOKENS = 400_000;
export const METER_SOFT_CUE_PERCENT = 65;
export const METER_URGENT_CUE_PERCENT = 80;

export type ParsedCheckpointThreshold =
  | { kind: "off" }
  | { kind: "percent"; percent: number }
  | { kind: "tokens"; tokens: number };

export function parseCheckpointThreshold(raw: string): ParsedCheckpointThreshold | null {
  const trimmed = raw.trim();
  if (!trimmed || /^(?:off|none|0)$/i.test(trimmed)) {
    return { kind: "off" };
  }
  const pctMatch = /^(\d+(?:\.\d+)?)\s*%$/.exec(trimmed);
  if (pctMatch) {
    const pct = Number(pctMatch[1]);
    if (!Number.isFinite(pct) || pct < 10 || pct > 95) {
      return null;
    }
    return { kind: "percent", percent: Math.round(pct) };
  }
  const tokMatch = /^([0-9][0-9_,]*(?:\.[0-9]+)?)\s*([km])?$/i.exec(trimmed);
  if (tokMatch) {
    const num = Number(tokMatch[1]!.replace(/[,_]/g, ""));
    if (!Number.isFinite(num) || num <= 0) {
      return null;
    }
    const unit = (tokMatch[2] ?? "").toLowerCase();
    const mult = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
    const tokens = Math.round(num * mult);
    if (tokens < 10_000 || tokens > 10_000_000) {
      return null;
    }
    return { kind: "tokens", tokens };
  }
  return null;
}

export const sessionToolsStateSchema = z.enum([
  "attached",
  "read_only",
  "unattached",
  "pending",
]);

export type SessionToolsState = z.infer<typeof sessionToolsStateSchema>;

export const sessionSnapshotSchema = z
  .object({
    threadId: z.string().min(1),
    providerId: z.string().min(1),
    model: z.string().nullable(),
    modelContextWindow: z.number().int().nonnegative(),
    effectiveCeilingTokens: z.number().int().nonnegative(),
    usedTokens: z.number().int().nonnegative(),
    cachedInputTokens: z.number().int().nonnegative(),
    checkpointCount: z.number().int().nonnegative(),
    compactionGen: z.number().int().nonnegative(),
    turnStartedAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    meterStepInterval: z.number().int().min(1).max(50),
    canCheckpoint: z.boolean().optional(),
    checkpointThreshold: z.string().optional(),
    stagedAtSeq: z.number().int().nonnegative().nullable().optional(),
    supersededAtSeq: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();

export type SessionSnapshot = z.infer<typeof sessionSnapshotSchema>;

export const hostContract = defineRpcContract({
  syncHooks: {
    input: z
      .object({
        enabled: z.boolean(),
        geminiDirs: z.array(z.string()),
        claudeDirs: z.array(z.string()),
        codexHomes: z.array(z.string()),
        piAgentDirs: z.array(z.string()),
        ompAgentDirs: z.array(z.string()),
      })
      .strict(),
    output: z
      .object({
        hookPath: z.string(),
        agyPaths: z.array(z.string()),
        claudePaths: z.array(z.string()),
        codexPaths: z.array(z.string()),
        piPaths: z.array(z.string()),
        ompPaths: z.array(z.string()),
        sweptSessionFiles: z.number().int().nonnegative(),
      })
      .strict(),
  },
  writeSession: {
    input: z
      .object({
        providerThreadId: z.string().min(1),
        session: sessionSnapshotSchema,
      })
      .strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  deleteSession: {
    input: z
      .object({
        providerThreadId: z.string().min(1),
      })
      .strict(),
    output: z
      .object({
        removed: z.number().int().nonnegative(),
      })
      .strict(),
  },
  getHooksStatus: {
    experimental_retryable: true,
    input: z
      .object({
        geminiDirs: z.array(z.string()),
        claudeDirs: z.array(z.string()),
        codexHomes: z.array(z.string()),
        piAgentDirs: z.array(z.string()),
        ompAgentDirs: z.array(z.string()),
      })
      .strict(),
    output: z
      .object({
        hookPath: z.string(),
        hookFileExists: z.boolean(),
        agyInstalled: z.boolean(),
        claudeInstalled: z.boolean(),
        codexInstalled: z.boolean(),
        piInstalled: z.boolean(),
        ompInstalled: z.boolean(),
      })
      .strict(),
  },
});

export const checkpointSummarySchema = z
  .object({
    cpNumber: z.number().int().positive(),
    createdAtMs: z.number().int().nonnegative(),
    stagedAtSeq: z.number().int().nonnegative(),
    clearSeq: z.number().int().nonnegative(),
    tokensBefore: z.number().int().nonnegative().nullable(),
    pinned: z.string().nullable(),
    brief: z.string(),
    mechanicalFooter: z.string(),
    nextStep: z.string().nullable(),
    triggerKind: z.enum(["agent", "user_warm", "overflow_recovery"]),
  })
  .strict();

export type CheckpointSummary = z.infer<typeof checkpointSummarySchema>;

export const threadInspectorStateSchema = z
  .object({
    threadId: z.string().min(1),
    isBlackholeRunning: z.boolean(),
    enabled: z.boolean(),
    enabledByDefault: z.boolean(),
    activeMemory: z.boolean(),
    pinned: z.string().nullable(),
    brief: z.string().nullable(),
    mechanicalFooter: z.string().nullable(),
    checkpointCount: z.number().int().nonnegative(),
    pendingCheckpoint: z.boolean(),
    queuedWarmCheckpoint: z.boolean(),
    lastUsedTokens: z.number().int().nonnegative(),
    lastCachedTokens: z.number().int().nonnegative(),
    contextWindowTokens: z.number().int().nonnegative().nullable(),
    autoCompactTokens: z.number().int().nonnegative().nullable(),
    effectiveCeilingTokens: z.number().int().nonnegative().nullable(),
    providerId: z.string().nullable(),
    canRecoverOverflow: z.boolean(),
    sessionToolsState: sessionToolsStateSchema,
    lastCheckpointError: z.string().nullable(),
    checkpoints: z.array(checkpointSummarySchema),
  })
  .strict();

export type ThreadInspectorState = z.infer<typeof threadInspectorStateSchema>;

export const appRpcContract = defineRpcContract({
  getThreadState: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: threadInspectorStateSchema,
    tags: ({ threadId }) => ["freehand:global", `freehand:thread:${threadId}`],
  },
  triggerCheckpoint: {
    input: z
      .object({
        threadId: z.string().min(1),
        recover: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        ok: z.literal(true),
        mode: z.enum(["warm_prompt", "overflow_recovery"]),
        delivery: z.enum(["sent", "queued", "recovered"]),
        message: z.string(),
      })
      .strict(),
  },
  forgetWorkingMemory: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  setThreadEnabled: {
    input: z
      .object({
        threadId: z.string().min(1),
        enabled: z.boolean(),
      })
      .strict(),
    output: z
      .object({
        ok: z.literal(true),
        enabled: z.boolean(),
      })
      .strict(),
  },
});

export function computeEffectiveCeilingTokens(
  providerId: string | null,
  contextWindowTokens: number | null,
  autoCompactTokens: number | null,
): number | null {
  const validWindow =
    contextWindowTokens !== null && contextWindowTokens > 0
      ? contextWindowTokens
      : null;
  if (autoCompactTokens !== null && autoCompactTokens > 0) {
    return validWindow !== null
      ? Math.min(autoCompactTokens, validWindow)
      : autoCompactTokens;
  }
  if (providerId === "antigravity-plus") {
    return validWindow !== null
      ? Math.min(validWindow, ANTIGRAVITY_AUTO_COMPACT_CEILING)
      : ANTIGRAVITY_AUTO_COMPACT_CEILING;
  }
  return validWindow;
}

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const val = tokens / 1_000_000;
    return `${val >= 10 ? val.toFixed(1) : val.toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (tokens >= 1_000) {
    const val = tokens / 1_000;
    return `${val.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(Math.max(0, Math.round(tokens)));
}

export function formatElapsedMinutes(elapsedMs: number): string {
  const seconds = Math.max(0, elapsedMs) / 1_000;
  if (seconds < 60) {
    return `${Math.round(seconds)}s`;
  }
  return `${(seconds / 60).toFixed(1)}m`;
}

export function computeCachePercent(
  cachedTokens: number,
  usedTokens: number,
): number {
  if (usedTokens <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((cachedTokens / usedTokens) * 100)));
}

export function formatContextSummary(
  usedTokens: number,
  effectiveCeilingTokens: number,
  modelContextWindow: number,
): string {
  const usedStr = formatCompactTokens(usedTokens);
  if (effectiveCeilingTokens <= 0) {
    return usedStr;
  }
  const pct = Math.min(999, Math.round((usedTokens / effectiveCeilingTokens) * 100));
  const ceilStr = formatCompactTokens(effectiveCeilingTokens);
  return modelContextWindow > effectiveCeilingTokens
    ? `${usedStr} / ${ceilStr} auto-compact (${pct}%, ${formatCompactTokens(modelContextWindow)} max)`
    : `${usedStr} / ${ceilStr} (${pct}%)`;
}

export function getMeterCueBand(
  usedTokens: number,
  effectiveCeilingTokens: number,
  checkpointThreshold: string = DEFAULT_CHECKPOINT_THRESHOLD,
): 0 | 1 | 2 {
  if (usedTokens <= 0) return 0;
  const parsed =
    parseCheckpointThreshold(checkpointThreshold) ?? {
      kind: "tokens" as const,
      tokens: DEFAULT_CHECKPOINT_TOKENS,
    };
  if (parsed.kind === "off") return 0;

  if (parsed.kind === "percent") {
    if (effectiveCeilingTokens <= 0) return 0;
    const pct = Math.min(999, Math.round((usedTokens / effectiveCeilingTokens) * 100));
    const softPct = parsed.percent;
    const urgentPct = Math.max(softPct, Math.min(92, softPct + 15));
    if (pct >= urgentPct) return 2;
    if (pct >= softPct) return 1;
    return 0;
  }

  const softTokens =
    effectiveCeilingTokens > 0
      ? Math.min(parsed.tokens, Math.round(effectiveCeilingTokens * 0.85))
      : parsed.tokens;
  const rawUrgent = Math.round(parsed.tokens * 1.2);
  const urgentTokens = Math.max(
    softTokens,
    effectiveCeilingTokens > 0
      ? Math.min(rawUrgent, Math.round(effectiveCeilingTokens * 0.9))
      : rawUrgent,
  );
  if (usedTokens >= urgentTokens) return 2;
  if (usedTokens >= softTokens) return 1;
  return 0;
}

export function formatMeterLine(params: {
  step: number;
  usedTokens: number;
  effectiveCeilingTokens: number;
  modelContextWindow: number;
  cachedInputTokens: number;
  checkpointCount: number;
  elapsedMs: number;
  canCheckpoint?: boolean;
  checkpointThreshold?: string;
  stagedAtSeq?: number | null;
  supersededAtSeq?: number | null;
}): string {
  const ctxPart = `ctx ${formatContextSummary(
    params.usedTokens,
    params.effectiveCeilingTokens,
    params.modelContextWindow,
  )}`;
  const cachePct = computeCachePercent(
    params.cachedInputTokens,
    params.usedTokens,
  );
  const canCheckpoint = params.canCheckpoint !== false;
  const superseded = canCheckpoint && (params.supersededAtSeq ?? 0) > 0;
  const staged = canCheckpoint && (params.stagedAtSeq ?? 0) > 0;
  const cueBand = canCheckpoint
    ? getMeterCueBand(
        params.usedTokens,
        params.effectiveCeilingTokens,
        params.checkpointThreshold,
      )
    : 0;
  const nearAutoCompact =
    params.effectiveCeilingTokens > 0 &&
    Math.round((params.usedTokens / params.effectiveCeilingTokens) * 100) >=
      METER_URGENT_CUE_PERCENT;
  const cuePart = superseded
    ? " | prior staged checkpoint was cancelled by queued input — re-call freehand_checkpoint now"
    : staged
      ? " | checkpoint already staged — finish turn now or re-call freehand_checkpoint to refresh brief"
      : cueBand === 2
        ? nearAutoCompact
          ? " | nearing auto-compact — call freehand_checkpoint before new work"
          : " | past checkpoint target — call freehand_checkpoint before new work"
        : cueBand === 1
          ? " | call freehand_checkpoint at next clean boundary"
          : "";

  return `[meter] step ${params.step} | ${ctxPart} | cached ${cachePct}% | CP #${params.checkpointCount} | ${formatElapsedMinutes(params.elapsedMs)}${cuePart}`;
}
