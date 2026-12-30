const SHARED_METER_RUNTIME_JS = `function formatCompactTokens(tokens) {
  if (tokens >= 1_000_000) {
    const val = tokens / 1_000_000;
    return (val >= 10 ? val.toFixed(1) : val.toFixed(2).replace(/\\.?0+$/, "")) + "M";
  }
  if (tokens >= 1_000) {
    const val = tokens / 1_000;
    return val.toFixed(1).replace(/\\.0$/, "") + "k";
  }
  return String(Math.max(0, Math.round(tokens)));
}

function formatElapsed(elapsedMs) {
  const seconds = Math.max(0, elapsedMs) / 1000;
  if (seconds < 60) return Math.round(seconds) + "s";
  return (seconds / 60).toFixed(1) + "m";
}

function computeCachePercent(cachedInputTokens, usedTokens) {
  return usedTokens > 0
    ? Math.min(100, Math.max(0, Math.round((cachedInputTokens / usedTokens) * 100)))
    : 0;
}

const DEFAULT_CHECKPOINT_THRESHOLD = "400k";
const DEFAULT_CHECKPOINT_TOKENS = 400_000;
const METER_SOFT_CUE_PERCENT = 65;
const METER_URGENT_CUE_PERCENT = 80;

function parseCheckpointThreshold(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || /^(?:off|none|0)$/i.test(trimmed)) {
    return { kind: "off" };
  }
  const pctMatch = /^(\\d+(?:\\.\\d+)?)\\s*%$/.exec(trimmed);
  if (pctMatch) {
    const pct = Number(pctMatch[1]);
    if (!Number.isFinite(pct) || pct < 10 || pct > 95) {
      return null;
    }
    return { kind: "percent", percent: Math.round(pct) };
  }
  const tokMatch = /^([0-9][0-9_,]*(?:\\.[0-9]+)?)\\s*([km])?$/i.exec(trimmed);
  if (tokMatch) {
    const num = Number(tokMatch[1].replace(/[,_]/g, ""));
    if (!Number.isFinite(num) || num <= 0) {
      return null;
    }
    const unit = (tokMatch[2] || "").toLowerCase();
    const mult = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
    const tokens = Math.round(num * mult);
    if (tokens < 10_000 || tokens > 10_000_000) {
      return null;
    }
    return { kind: "tokens", tokens };
  }
  return null;
}

function getMeterCueBand(usedTokens, effectiveCeilingTokens, checkpointThreshold) {
  if (usedTokens <= 0) return 0;
  const parsed =
    parseCheckpointThreshold(
      checkpointThreshold !== undefined ? checkpointThreshold : DEFAULT_CHECKPOINT_THRESHOLD,
    ) || { kind: "tokens", tokens: DEFAULT_CHECKPOINT_TOKENS };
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

function formatMeterLine({
  step,
  usedTokens,
  effectiveCeilingTokens,
  modelContextWindow,
  cachedInputTokens,
  checkpointCount,
  elapsedMs,
  canCheckpoint,
  checkpointThreshold,
  stagedAtSeq,
  supersededAtSeq,
}) {
  const usedStr = formatCompactTokens(usedTokens);
  let ctxPart;
  if (effectiveCeilingTokens > 0) {
    const pct = Math.min(999, Math.round((usedTokens / effectiveCeilingTokens) * 100));
    ctxPart =
      modelContextWindow > effectiveCeilingTokens
        ? "ctx " +
          usedStr +
          " / " +
          formatCompactTokens(effectiveCeilingTokens) +
          " auto-compact (" +
          pct +
          "%, " +
          formatCompactTokens(modelContextWindow) +
          " max)"
        : "ctx " + usedStr + " / " + formatCompactTokens(effectiveCeilingTokens) + " (" + pct + "%)";
  } else {
    ctxPart = "ctx " + usedStr;
  }

  const cachePct = computeCachePercent(cachedInputTokens, usedTokens);
  const checkpointEnabled = canCheckpoint !== false;
  const superseded = checkpointEnabled && Number(supersededAtSeq ?? 0) > 0;
  const staged = checkpointEnabled && Number(stagedAtSeq ?? 0) > 0;
  const cueBand = checkpointEnabled
    ? getMeterCueBand(usedTokens, effectiveCeilingTokens, checkpointThreshold)
    : 0;
  const nearAutoCompact =
    effectiveCeilingTokens > 0 &&
    Math.round((usedTokens / effectiveCeilingTokens) * 100) >= METER_URGENT_CUE_PERCENT;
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

  return (
    "[meter] step " +
    step +
    " | " +
    ctxPart +
    " | cached " +
    cachePct +
    "% | CP #" +
    checkpointCount +
    " | " +
    formatElapsed(elapsedMs) +
    cuePart
  );
}

function readCheckpointAlerts(session, meterState, canCheckpoint) {
  const stagedAtSeq =
    canCheckpoint && typeof session.stagedAtSeq === "number" && session.stagedAtSeq > 0
      ? session.stagedAtSeq
      : 0;
  const supersededAtSeq =
    canCheckpoint && typeof session.supersededAtSeq === "number" && session.supersededAtSeq > 0
      ? session.supersededAtSeq
      : 0;
  if (stagedAtSeq === 0) meterState.lastStagedAtSeq = 0;
  if (supersededAtSeq === 0) meterState.lastSupersededAtSeq = 0;
  const alertForceEmit =
    (supersededAtSeq > 0 && supersededAtSeq !== meterState.lastSupersededAtSeq) ||
    (stagedAtSeq > 0 && stagedAtSeq !== meterState.lastStagedAtSeq);
  return { stagedAtSeq, supersededAtSeq, alertForceEmit };
}

function isSafeSessionKey(key) {
  return (
    typeof key === "string" &&
    key.length > 0 &&
    !key.includes("/") &&
    !key.includes("\\\\") &&
    !key.includes("..")
  );
}

function readMeterState(meterPath, compactionGen) {
  const fresh = {
    lastBaseTokens: 0,
    pendingDeltaTokens: 0,
    lastEmittedTokens: 0,
    stepCount: 0,
    stepsSinceEmit: 0,
    lastInvocationNum: -1,
    lastCueBand: 0,
    lastCueThreshold: "",
    lastStagedAtSeq: 0,
    lastSupersededAtSeq: 0,
    compactionGen,
  };
  try {
    const raw = fs.readFileSync(meterPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && parsed.compactionGen === compactionGen) {
      return {
        lastBaseTokens: Number(parsed.lastBaseTokens ?? 0),
        pendingDeltaTokens: Number(parsed.pendingDeltaTokens ?? 0),
        lastEmittedTokens: Number(parsed.lastEmittedTokens ?? 0),
        stepCount: Number(parsed.stepCount ?? 0),
        stepsSinceEmit: Number(parsed.stepsSinceEmit ?? 0),
        lastInvocationNum: Number(parsed.lastInvocationNum ?? -1),
        lastCueBand: Number(parsed.lastCueBand ?? 0),
        lastCueThreshold: typeof parsed.lastCueThreshold === "string" ? parsed.lastCueThreshold : "",
        lastStagedAtSeq: Number(parsed.lastStagedAtSeq ?? 0),
        lastSupersededAtSeq: Number(parsed.lastSupersededAtSeq ?? 0),
        compactionGen,
      };
    }
  } catch {
    // Missing or unreadable meter state starts fresh.
  }
  return fresh;
}

function writeMeterState(meterPath, state) {
  const tmpPath = meterPath + ".tmp." + process.pid + "." + Date.now();
  fs.writeFileSync(tmpPath, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmpPath, meterPath);
}`;

export const METER_HOOK_SOURCE = `#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CHUNK_BYTES = 64 * 1024;
const MAX_SCAN_BYTES = 512 * 1024;
const STALE_MS = 24 * 3600 * 1000;
const SPIKE_DELTA_TOKENS = 20_000;

function readCodexAutoCompactLimit() {
  const codexHome = (process.env.CODEX_HOME || "").trim() || path.join(os.homedir(), ".codex");
  let raw;
  try {
    raw = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  } catch {
    return null;
  }
  for (const rawLine of raw.split(/\\r?\\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("[")) break;
    const limitMatch = /^model_auto_compact_token_limit\\s*=\\s*([0-9][0-9_]*)$/.exec(line);
    if (limitMatch) {
      const limit = Number(limitMatch[1].replace(/_/g, ""));
      return Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : null;
    }
  }
  return null;
}

function writeJson(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

${SHARED_METER_RUNTIME_JS}

function scanJsonlBackward(filePath, visitor) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    let pos = stat.size;
    let totalRead = 0;
    let carry = "";
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);

    while (pos > 0 && totalRead < MAX_SCAN_BYTES) {
      const toRead = Math.min(CHUNK_BYTES, pos, MAX_SCAN_BYTES - totalRead);
      pos -= toRead;
      const bytesRead = fs.readSync(fd, buf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;

      const chunkStr = buf.toString("utf8", 0, bytesRead) + carry;
      const lines = chunkStr.split("\\n");
      const atLimit = pos === 0 || totalRead >= MAX_SCAN_BYTES;
      carry = atLimit ? "" : (lines.shift() ?? "");

      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (visitor(parsed, line) === true) {
          return;
        }
      }
    }

    if (carry.trim()) {
      try {
        visitor(JSON.parse(carry.trim()), carry.trim());
      } catch {
        // Ignore partial leading line truncated by MAX_SCAN_BYTES.
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function estimateAgyTokens(transcriptPath, session) {
  let base = null;
  let cached = 0;
  let trailingChars = 0;

  if (typeof transcriptPath === "string" && transcriptPath.length > 0) {
    try {
      scanJsonlBackward(transcriptPath, (row, rawLine) => {
        const rowType = row?.type ?? row?.stepType;
        if (rowType === "PLANNER_RESPONSE" && row?.status === "DONE") {
          const u =
            row.usage ??
            row.metadata?.usage ??
            row.plannerResponse?.usage ??
            row;
          const inp = Number(u?.input_tokens ?? u?.inputTokens ?? 0);
          const cacheRead = Number(
            u?.cache_read_tokens ?? u?.cacheReadTokens ?? u?.cache_read_input_tokens ?? 0,
          );
          const out = Number(u?.output_tokens ?? u?.outputTokens ?? 0);
          base = inp + cacheRead + out;
          cached = cacheRead;
          return true;
        }
        if (rowType === "GENERIC" || row?.generic !== undefined) {
          const payload =
            typeof row.text === "string"
              ? row.text
              : typeof row.content === "string"
                ? row.content
                : rawLine;
          trailingChars += payload.length;
        }
        return false;
      });
    } catch {
      // Fall back to session snapshot if transcript cannot be read.
    }
  }

  if (base === null || !Number.isFinite(base)) {
    base = Number(session.usedTokens ?? 0);
    cached = Number(session.cachedInputTokens ?? 0);
  }
  const trailingDelta = Math.round(trailingChars / 4);
  return { base, trailingDelta, cached };
}

function estimateClaudeTokens(transcriptPath, session) {
  let base = null;
  let cached = 0;
  let trailingChars = 0;

  if (typeof transcriptPath === "string" && transcriptPath.length > 0) {
    try {
      scanJsonlBackward(transcriptPath, (row) => {
        const msg = row?.message;
        const usage = msg?.usage;
        if (
          usage &&
          (row?.type === "assistant" || msg?.role === "assistant")
        ) {
          const inp = Number(usage.input_tokens ?? 0);
          const cacheRead = Number(usage.cache_read_input_tokens ?? 0);
          const cacheCreate = Number(usage.cache_creation_input_tokens ?? 0);
          const out = Number(usage.output_tokens ?? 0);
          base = inp + cacheRead + cacheCreate + out;
          cached = cacheRead;
          return true;
        }

        if (row?.type === "user" || msg?.role === "user") {
          const content = msg?.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block?.type === "tool_result") {
                const payload =
                  typeof block.content === "string"
                    ? block.content
                    : JSON.stringify(block.content ?? "");
                trailingChars += payload.length;
              }
            }
          } else if (row?.toolUseResult !== undefined) {
            const payload =
              typeof row.toolUseResult === "string"
                ? row.toolUseResult
                : JSON.stringify(row.toolUseResult);
            trailingChars += payload.length;
          }
        }
        return false;
      });
    } catch {
      // Fall back to session snapshot if transcript cannot be read.
    }
  }

  if (base === null || !Number.isFinite(base)) {
    base = Number(session.usedTokens ?? 0);
    cached = Number(session.cachedInputTokens ?? 0);
  }
  const trailingDelta = Math.round(trailingChars / 4);
  return { base, trailingDelta, cached };
}

function main() {
  const rawInput = fs.readFileSync(0, "utf8").trim();
  if (!rawInput) {
    writeJson({});
    return;
  }

  const input = JSON.parse(rawInput);

  if (input.agent_id || input.parentConversationId) {
    writeJson({});
    return;
  }

  const sessionId = input.session_id ?? input.conversationId;
  if (!isSafeSessionKey(sessionId)) {
    writeJson({});
    return;
  }

  const hookDir = path.dirname(fileURLToPath(import.meta.url));
  const sessionsDir = path.join(hookDir, "sessions");
  const sessionPath = path.join(sessionsDir, sessionId + ".json");

  let session;
  try {
    session = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  } catch {
    writeJson({});
    return;
  }

  if (
    !session ||
    typeof session.updatedAtMs !== "number" ||
    Date.now() - session.updatedAtMs > STALE_MS
  ) {
    writeJson({});
    return;
  }

  const interval = Math.max(1, Math.min(50, Number(session.meterStepInterval ?? 5)));
  const compactionGen = Number(session.compactionGen ?? 0);
  const meterPath = path.join(sessionsDir, sessionId + ".meter.json");
  const meterState = readMeterState(meterPath, compactionGen);
  const elapsedMs =
    typeof session.turnStartedAtMs === "number" && session.turnStartedAtMs > 0
      ? Date.now() - session.turnStartedAtMs
      : 0;

  const canCheckpoint = session.canCheckpoint !== false;
  const checkpointThreshold =
    typeof session.checkpointThreshold === "string"
      ? session.checkpointThreshold
      : DEFAULT_CHECKPOINT_THRESHOLD;
  if (meterState.lastCueThreshold !== checkpointThreshold) {
    meterState.lastCueThreshold = checkpointThreshold;
    meterState.lastCueBand = 0;
  }

  const isAgy =
    session.providerId === "antigravity-plus" ||
    (typeof input.transcriptPath === "string" && input.transcriptPath.length > 0) ||
    typeof input.invocationNum === "number" ||
    typeof input.conversationId === "string";

  if (isAgy) {
    const invocationNum = Number(input.invocationNum ?? -1);
    if (!Number.isFinite(invocationNum) || invocationNum < 0) {
      writeJson({});
      return;
    }

    const { base, trailingDelta, cached } = estimateAgyTokens(
      input.transcriptPath,
      session,
    );
    const estUsedTokens = base + trailingDelta;
    if (estUsedTokens <= 0) {
      writeJson({});
      return;
    }

    const stepDelta =
      meterState.lastInvocationNum >= 0 && invocationNum > meterState.lastInvocationNum
        ? invocationNum - meterState.lastInvocationNum
        : 1;
    meterState.lastInvocationNum = invocationNum;
    meterState.lastBaseTokens = base;
    meterState.pendingDeltaTokens = trailingDelta;
    meterState.stepCount += stepDelta;
    meterState.stepsSinceEmit += stepDelta;

    const effectiveCeilingTokens = Number(session.effectiveCeilingTokens ?? 0);
    const alerts = readCheckpointAlerts(session, meterState, canCheckpoint);
    const cueBand = canCheckpoint
      ? getMeterCueBand(estUsedTokens, effectiveCeilingTokens, checkpointThreshold)
      : 0;
    const shouldEmit =
      meterState.stepsSinceEmit >= interval ||
      estUsedTokens - meterState.lastEmittedTokens >= SPIKE_DELTA_TOKENS ||
      cueBand > meterState.lastCueBand ||
      alerts.alertForceEmit;

    if (!shouldEmit) {
      writeMeterState(meterPath, meterState);
      writeJson({});
      return;
    }

    meterState.lastEmittedTokens = estUsedTokens;
    meterState.stepsSinceEmit = 0;
    meterState.lastCueBand = Math.max(meterState.lastCueBand, cueBand);
    meterState.lastStagedAtSeq = alerts.stagedAtSeq;
    meterState.lastSupersededAtSeq = alerts.supersededAtSeq;
    writeMeterState(meterPath, meterState);

    const meterLine = formatMeterLine({
      step: Math.max(1, meterState.stepCount),
      usedTokens: estUsedTokens,
      effectiveCeilingTokens,
      modelContextWindow: Number(session.modelContextWindow ?? 0),
      cachedInputTokens: cached,
      checkpointCount: Number(session.checkpointCount ?? 0),
      elapsedMs,
      canCheckpoint,
      checkpointThreshold,
      stagedAtSeq: alerts.stagedAtSeq,
      supersededAtSeq: alerts.supersededAtSeq,
    });

    writeJson({
      injectSteps: [{ systemMessage: { systemMessage: meterLine } }],
      terminationBehavior: "",
    });
    return;
  }

  const isClaude =
    session.providerId === "claude-code" ||
    (session.providerId !== "codex" &&
      typeof input.transcript_path === "string" &&
      input.transcript_path.length > 0);

  if (isClaude) {
    const { base, trailingDelta, cached } = estimateClaudeTokens(
      input.transcript_path,
      session,
    );

    const baseAdvanced = base !== meterState.lastBaseTokens;
    if (baseAdvanced) {
      meterState.lastBaseTokens = base;
      meterState.stepCount += 1;
      meterState.stepsSinceEmit += 1;
      meterState.pendingDeltaTokens = trailingDelta;
    } else if (trailingDelta > 0) {
      meterState.pendingDeltaTokens = Math.max(
        meterState.pendingDeltaTokens,
        trailingDelta,
      );
    }

    if (trailingDelta === 0 && input.tool_response !== undefined) {
      const respBytes = Buffer.byteLength(JSON.stringify(input.tool_response), "utf8");
      meterState.pendingDeltaTokens += Math.ceil(respBytes / 4);
    }

    const estUsedTokens = base + meterState.pendingDeltaTokens;
    const effectiveCeilingTokens = Number(session.effectiveCeilingTokens ?? 0);
    const alerts = readCheckpointAlerts(session, meterState, canCheckpoint);
    const cueBand = canCheckpoint
      ? getMeterCueBand(estUsedTokens, effectiveCeilingTokens, checkpointThreshold)
      : 0;
    const shouldEmit =
      meterState.stepsSinceEmit >= interval ||
      estUsedTokens - meterState.lastEmittedTokens >= SPIKE_DELTA_TOKENS ||
      cueBand > meterState.lastCueBand ||
      alerts.alertForceEmit;

    if (!shouldEmit) {
      writeMeterState(meterPath, meterState);
      writeJson({});
      return;
    }

    meterState.stepsSinceEmit = 0;
    meterState.lastEmittedTokens = estUsedTokens;
    meterState.lastCueBand = Math.max(meterState.lastCueBand, cueBand);
    meterState.lastStagedAtSeq = alerts.stagedAtSeq;
    meterState.lastSupersededAtSeq = alerts.supersededAtSeq;
    writeMeterState(meterPath, meterState);

    const meterLine = formatMeterLine({
      step: Math.max(1, meterState.stepCount),
      usedTokens: estUsedTokens,
      effectiveCeilingTokens,
      modelContextWindow: Number(session.modelContextWindow ?? 0),
      cachedInputTokens: cached,
      checkpointCount: Number(session.checkpointCount ?? 0),
      elapsedMs,
      canCheckpoint,
      checkpointThreshold,
      stagedAtSeq: alerts.stagedAtSeq,
      supersededAtSeq: alerts.supersededAtSeq,
    });

    writeJson({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: meterLine,
      },
    });
    return;
  }

  // Codex PostToolUse
  const base = Number(session.usedTokens ?? 0);
  if (base <= 0) {
    writeJson({});
    return;
  }

  const cached = Number(session.cachedInputTokens ?? 0);
  const respBytes = Buffer.byteLength(JSON.stringify(input.tool_response ?? ""), "utf8");
  const respDelta = Math.ceil(respBytes / 4);

  if (base !== meterState.lastBaseTokens) {
    meterState.lastBaseTokens = base;
    meterState.pendingDeltaTokens = respDelta;
    meterState.stepCount += 1;
    meterState.stepsSinceEmit += 1;
  } else {
    meterState.pendingDeltaTokens += respDelta;
  }

  const estUsedTokens = base + meterState.pendingDeltaTokens;
  const modelContextWindow = Number(session.modelContextWindow ?? 0);
  let effectiveCeilingTokens = Number(session.effectiveCeilingTokens ?? 0);
  if (!(effectiveCeilingTokens > 0 && modelContextWindow > effectiveCeilingTokens)) {
    const codexLimit = readCodexAutoCompactLimit();
    if (codexLimit !== null && modelContextWindow > codexLimit) {
      effectiveCeilingTokens = codexLimit;
    }
  }

  const alerts = readCheckpointAlerts(session, meterState, canCheckpoint);
  const cueBand = canCheckpoint
    ? getMeterCueBand(estUsedTokens, effectiveCeilingTokens, checkpointThreshold)
    : 0;
  const shouldEmit =
    meterState.stepsSinceEmit >= interval ||
    estUsedTokens - meterState.lastEmittedTokens >= SPIKE_DELTA_TOKENS ||
    cueBand > meterState.lastCueBand ||
    alerts.alertForceEmit;

  if (!shouldEmit) {
    writeMeterState(meterPath, meterState);
    writeJson({});
    return;
  }

  meterState.stepsSinceEmit = 0;
  meterState.lastEmittedTokens = estUsedTokens;
  meterState.lastCueBand = Math.max(meterState.lastCueBand, cueBand);
  meterState.lastStagedAtSeq = alerts.stagedAtSeq;
  meterState.lastSupersededAtSeq = alerts.supersededAtSeq;
  writeMeterState(meterPath, meterState);

  const meterLine = formatMeterLine({
    step: Math.max(1, meterState.stepCount),
    usedTokens: estUsedTokens,
    effectiveCeilingTokens,
    modelContextWindow,
    cachedInputTokens: cached,
    checkpointCount: Number(session.checkpointCount ?? 0),
    elapsedMs,
    canCheckpoint,
    checkpointThreshold,
    stagedAtSeq: alerts.stagedAtSeq,
    supersededAtSeq: alerts.supersededAtSeq,
  });

  writeJson({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: meterLine,
    },
  });
}

try {
  main();
} catch {
  writeJson({});
}
`;

export function buildPiOmpExtensionSource(sessionsDir: string): string {
  return `// Managed by bb-plugin-freehand. Passive mid-turn [meter] extension for Pi and OMP.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SESSIONS_DIR = ${JSON.stringify(sessionsDir)};
const STALE_MS = 24 * 3600 * 1000;
const SPIKE_DELTA_TOKENS = 20_000;
const PI_DEFAULT_RESERVE_TOKENS = 16_384;

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function readJsonRecord(filePath) {
  try {
    return asRecord(JSON.parse(fs.readFileSync(filePath, "utf8")));
  } catch {
    return {};
  }
}

function resolvePiAutoCompactCeiling(ctx, modelContextWindow) {
  if (!(modelContextWindow > 0)) return null;
  const extDir = path.dirname(fileURLToPath(import.meta.url));
  const agentDir = path.basename(extDir) === "extensions" ? path.dirname(extDir) : extDir;
  const globalCompaction = asRecord(readJsonRecord(path.join(agentDir, "settings.json")).compaction);
  const projectCompaction =
    typeof ctx?.cwd === "string" && ctx.cwd.length > 0
      ? asRecord(readJsonRecord(path.join(ctx.cwd, ".pi", "settings.json")).compaction)
      : {};

  const enabled =
    projectCompaction.enabled !== undefined
      ? projectCompaction.enabled
      : globalCompaction.enabled;
  if (enabled === false) return null;

  const modelOverrides = {
    ...asRecord(globalCompaction.modelOverrides),
    ...asRecord(projectCompaction.modelOverrides),
  };
  const modelKey =
    ctx?.model?.provider && ctx?.model?.id ? ctx.model.provider + "/" + ctx.model.id : null;
  const overrideReserve = modelKey ? modelOverrides[modelKey]?.reserveTokens : undefined;
  const configuredReserve =
    projectCompaction.reserveTokens !== undefined
      ? projectCompaction.reserveTokens
      : globalCompaction.reserveTokens;
  const reserve =
    typeof overrideReserve === "number" && Number.isFinite(overrideReserve) && overrideReserve >= 0
      ? overrideReserve
      : typeof configuredReserve === "number" && Number.isFinite(configuredReserve) && configuredReserve >= 0
        ? configuredReserve
        : PI_DEFAULT_RESERVE_TOKENS;

  const threshold = Math.floor(modelContextWindow - reserve);
  return threshold > 0 && threshold < modelContextWindow ? threshold : null;
}

${SHARED_METER_RUNTIME_JS}

function resolveTrackedSession(ctx) {
  const candidates = [];
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  if (isSafeSessionKey(sessionId)) {
    candidates.push(sessionId);
  }
  const sessionFile = ctx?.sessionManager?.getSessionFile?.();
  if (typeof sessionFile === "string" && sessionFile.length > 0) {
    const base = path.basename(sessionFile, ".jsonl");
    if (isSafeSessionKey(base) && !candidates.includes(base)) {
      candidates.push(base);
    }
  }

  const now = Date.now();
  for (const key of candidates) {
    try {
      const raw = fs.readFileSync(path.join(SESSIONS_DIR, key + ".json"), "utf8");
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed.updatedAtMs === "number" &&
        now - parsed.updatedAtMs <= STALE_MS
      ) {
        return { sessionKey: key, session: parsed };
      }
    } catch {
      // Untracked candidate key.
    }
  }
  return null;
}

function extractLatestBranchUsage(ctx) {
  try {
    const branch = ctx?.sessionManager?.getBranch?.();
    if (!Array.isArray(branch)) return null;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      const msg = entry?.message ?? entry;
      if (msg?.role !== "assistant" || msg?.stopReason === "error" || msg?.stopReason === "aborted") {
        continue;
      }
      const u = msg?.usage;
      if (!u || typeof u !== "object") continue;
      const input = Number(u.input ?? u.inputTokens ?? u.input_tokens ?? 0);
      const output = Number(u.output ?? u.outputTokens ?? u.output_tokens ?? 0);
      const cacheRead = Number(
        u.cacheRead ?? u.cacheReadTokens ?? u.cache_read_input_tokens ?? u.cache_read_tokens ?? 0,
      );
      const cacheWrite = Number(
        u.cacheWrite ?? u.cacheCreationTokens ?? u.cache_creation_input_tokens ?? 0,
      );
      const total = input + output + cacheRead + cacheWrite;
      if (total > 0) {
        return { total, cacheRead };
      }
    }
  } catch {
    // Fall back to session snapshot values.
  }
  return null;
}

function estimateContentTokens(content) {
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      chars += block.text.length;
    } else if (block.type === "image") {
      chars += 4_000;
    } else {
      try {
        chars += JSON.stringify(block).length;
      } catch {}
    }
  }
  return Math.ceil(chars / 4);
}

export default function bbFreehandMeterExtension(pi) {
  if (!pi || typeof pi.on !== "function") return;

  let activeTurnSeq = 0;
  let lastCountedTurnSeq = -1;
  let agentStartedAtMs = 0;
  let liveOmpThreshold = null;
  let breakdownPending = false;
  let breakdownTurnSeq = -1;

  function refreshOmpBreakdown(ctx, turnSeq) {
    if (breakdownPending || typeof ctx?.getContextBreakdown !== "function") return;
    breakdownPending = true;
    breakdownTurnSeq = turnSeq;
    Promise.resolve(ctx.getContextBreakdown())
      .then((breakdown) => {
        const threshold = breakdown?.thresholdTokens;
        liveOmpThreshold =
          typeof threshold === "number" && Number.isFinite(threshold) && threshold > 0
            ? Math.floor(threshold)
            : null;
      })
      .catch(() => {})
      .finally(() => {
        breakdownPending = false;
      });
  }

  pi.on("agent_start", (_event, ctx) => {
    agentStartedAtMs = Date.now();
    refreshOmpBreakdown(ctx, activeTurnSeq);
  });

  pi.on("turn_start", (_event, ctx) => {
    activeTurnSeq += 1;
    refreshOmpBreakdown(ctx, activeTurnSeq);
  });

  pi.on("tool_result", (event, ctx) => {
    try {
      if (!event || event.parentToolCallId) return undefined;
      const toolName = String(event.toolName ?? "");
      if (
        toolName === "freehand_checkpoint" ||
        toolName.endsWith("__freehand_checkpoint") ||
        toolName.endsWith("_freehand_checkpoint")
      ) {
        return undefined;
      }

      const tracked = resolveTrackedSession(ctx);
      if (!tracked) return undefined;

      if (breakdownTurnSeq !== activeTurnSeq) {
        refreshOmpBreakdown(ctx, activeTurnSeq);
      }

      const { sessionKey, session } = tracked;
      const cu = ctx?.getContextUsage?.();
      const branchUsage = extractLatestBranchUsage(ctx);

      const cuTokens =
        typeof cu?.tokens === "number" && Number.isFinite(cu.tokens) && cu.tokens > 0
          ? cu.tokens
          : null;
      const baseTokens =
        cuTokens ??
        branchUsage?.total ??
        Number(session.usedTokens ?? 0);
      const cachedTokens =
        branchUsage?.cacheRead ??
        Number(session.cachedInputTokens ?? 0);
      const resultDelta = estimateContentTokens(event.content);

      const interval = Math.max(1, Math.min(50, Number(session.meterStepInterval ?? 5)));
      const compactionGen = Number(session.compactionGen ?? 0);
      const meterPath = path.join(SESSIONS_DIR, sessionKey + ".meter.json");
      const meterState = readMeterState(meterPath, compactionGen);

      const isNewStep =
        (activeTurnSeq > 0 && activeTurnSeq !== lastCountedTurnSeq) ||
        (activeTurnSeq === 0 && baseTokens !== meterState.lastBaseTokens);

      if (isNewStep) {
        lastCountedTurnSeq = activeTurnSeq;
        meterState.lastBaseTokens = baseTokens;
        meterState.pendingDeltaTokens = resultDelta;
        meterState.stepCount += 1;
        meterState.stepsSinceEmit += 1;
      } else if (baseTokens > meterState.lastBaseTokens) {
        meterState.lastBaseTokens = baseTokens;
        meterState.pendingDeltaTokens = resultDelta;
      } else {
        meterState.pendingDeltaTokens += resultDelta;
      }

      const estUsedTokens = meterState.lastBaseTokens + meterState.pendingDeltaTokens;
      if (estUsedTokens <= 0) {
        writeMeterState(meterPath, meterState);
        return undefined;
      }

      const liveWin =
        typeof cu?.contextWindow === "number" && cu.contextWindow > 0
          ? cu.contextWindow
          : Number(session.modelContextWindow ?? 0);
      const configuredCeiling = Number(session.effectiveCeilingTokens ?? 0);
      const modelContextWindow = liveWin > 0 ? liveWin : configuredCeiling;
      let effectiveCeilingTokens = configuredCeiling > 0 ? configuredCeiling : liveWin;

      if (!(effectiveCeilingTokens > 0 && modelContextWindow > effectiveCeilingTokens)) {
        if (typeof ctx?.getContextBreakdown === "function") {
          if (liveOmpThreshold !== null && modelContextWindow > liveOmpThreshold) {
            effectiveCeilingTokens = liveOmpThreshold;
          }
        } else if (session.providerId === "pi") {
          const piThreshold = resolvePiAutoCompactCeiling(ctx, modelContextWindow);
          if (piThreshold !== null) {
            effectiveCeilingTokens = piThreshold;
          }
        }
      }

      const canCheckpoint = session.canCheckpoint !== false;
      const checkpointThreshold =
        typeof session.checkpointThreshold === "string"
          ? session.checkpointThreshold
          : DEFAULT_CHECKPOINT_THRESHOLD;
      if (meterState.lastCueThreshold !== checkpointThreshold) {
        meterState.lastCueThreshold = checkpointThreshold;
        meterState.lastCueBand = 0;
      }
      const alerts = readCheckpointAlerts(session, meterState, canCheckpoint);
      const cueBand = canCheckpoint
        ? getMeterCueBand(estUsedTokens, effectiveCeilingTokens, checkpointThreshold)
        : 0;
      const shouldEmit =
        meterState.stepsSinceEmit >= interval ||
        estUsedTokens - meterState.lastEmittedTokens >= SPIKE_DELTA_TOKENS ||
        cueBand > meterState.lastCueBand ||
        alerts.alertForceEmit;

      if (!shouldEmit) {
        writeMeterState(meterPath, meterState);
        return undefined;
      }

      meterState.stepsSinceEmit = 0;
      meterState.lastEmittedTokens = estUsedTokens;
      meterState.lastCueBand = Math.max(meterState.lastCueBand, cueBand);
      meterState.lastStagedAtSeq = alerts.stagedAtSeq;
      meterState.lastSupersededAtSeq = alerts.supersededAtSeq;
      writeMeterState(meterPath, meterState);

      const startedAt =
        typeof session.turnStartedAtMs === "number" && session.turnStartedAtMs > 0
          ? session.turnStartedAtMs
          : agentStartedAtMs;
      const elapsedMs = startedAt > 0 ? Date.now() - startedAt : 0;

      const meterLine = formatMeterLine({
        step: Math.max(1, meterState.stepCount),
        usedTokens: estUsedTokens,
        effectiveCeilingTokens,
        modelContextWindow,
        cachedInputTokens: cachedTokens,
        checkpointCount: Number(session.checkpointCount ?? 0),
        elapsedMs,
        canCheckpoint,
        checkpointThreshold,
        stagedAtSeq: alerts.stagedAtSeq,
        supersededAtSeq: alerts.supersededAtSeq,
      });

      const nextContent = Array.isArray(event.content)
        ? [...event.content, { type: "text", text: meterLine }]
        : [{ type: "text", text: meterLine }];

      if (event.structuredContent !== undefined) {
        return {
          content: nextContent,
          structuredContent: event.structuredContent,
        };
      }
      return { content: nextContent };
    } catch {
      return undefined;
    }
  });
}
`;
}

