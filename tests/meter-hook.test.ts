import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatMeterLine } from "../src/contract.js";
import {
  METER_HOOK_SOURCE,
  buildPiOmpExtensionSource,
} from "../src/meter-hook-source.js";

function runHook(
  hookPath: string,
  payload: unknown,
  envOverrides?: Record<string, string>,
): Record<string, unknown> {
  const proc = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 5_000,
    env: {
      ...process.env,
      CODEX_HOME: path.join(path.dirname(hookPath), "empty-codex-home"),
      ...envOverrides,
    },
  });
  expect(proc.status).toBe(0);
  expect(proc.stderr).toBe("");
  return JSON.parse(proc.stdout.trim()) as Record<string, unknown>;
}

describe("meter-hook.mjs subprocess execution", () => {
  let tmpDir: string;
  let hookPath: string;
  let sessionsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-meter-test-"));
    hookPath = path.join(tmpDir, "meter-hook.mjs");
    sessionsDir = path.join(tmpDir, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(hookPath, METER_HOOK_SOURCE, { mode: 0o700 });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeSession(sessionId: string, overrides: Record<string, unknown> = {}) {
    const base = {
      threadId: "thr_test",
      providerId: "antigravity-plus",
      model: "gemini-4-carbon",
      modelContextWindow: 1_048_576,
      effectiveCeilingTokens: 512_000,
      usedTokens: 100_000,
      cachedInputTokens: 90_000,
      checkpointCount: 1,
      compactionGen: 0,
      turnStartedAtMs: Date.now() - 120_000,
      updatedAtMs: Date.now(),
      meterStepInterval: 5,
      ...overrides,
    };
    fs.writeFileSync(path.join(sessionsDir, `${sessionId}.json`), JSON.stringify(base));
  }

  it("fast-exits with {} for subagents, missing sessions, and 24h-stale sessions", () => {
    writeSession("sess_root");

    // Claude/Codex subagent
    expect(
      runHook(hookPath, {
        session_id: "sess_root",
        agent_id: "subagent_1",
        tool_response: "ok",
      }),
    ).toEqual({});

    // Agy subagent
    expect(
      runHook(hookPath, {
        conversationId: "sess_root",
        parentConversationId: "parent_conv",
        invocationNum: 5,
      }),
    ).toEqual({});

    // Non-BB standalone CLI (missing session file)
    expect(
      runHook(hookPath, {
        session_id: "untracked_cli_session",
        tool_response: "ok",
      }),
    ).toEqual({});

    // >24h stale session
    writeSession("sess_stale", { updatedAtMs: Date.now() - 25 * 3600 * 1000 });
    expect(
      runHook(hookPath, {
        conversationId: "sess_stale",
        invocationNum: 5,
      }),
    ).toEqual({});
  });

  it("handles agy PreInvocation including >64 KB trailing tool result across chunk boundaries", () => {
    writeSession("agy_conv_1", {
      providerId: "antigravity-plus",
      modelContextWindow: 1_048_576,
      effectiveCeilingTokens: 512_000,
      checkpointCount: 1,
      meterStepInterval: 5,
    });

    const transcriptPath = path.join(tmpDir, "agy-transcript.jsonl");
    const plannerRow = JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      usage: {
        input_tokens: 10_000,
        cache_read_tokens: 130_000,
        output_tokens: 3_500,
      },
    });
    // >80 KB trailing GENERIC row (exceeds 64 KB single-chunk window AND triggers >=20k spike!)
    const hugeToolRow = JSON.stringify({
      type: "GENERIC",
      content: "A".repeat(88_000),
    });
    fs.writeFileSync(transcriptPath, `${plannerRow}\n${hugeToolRow}\n`);

    // invocationNum=1 is not a multiple of 5, but estUsed = 143,500 + 22,000 = 165,500 >= 20,000 above 0 -> emits!
    const out1 = runHook(hookPath, {
      conversationId: "agy_conv_1",
      transcriptPath,
      invocationNum: 1,
    });
    expect(out1.terminationBehavior).toBe("");
    const injectSteps = out1.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
    expect(injectSteps).toHaveLength(1);
    const line1 = injectSteps[0]!.systemMessage.systemMessage;
    expect(line1).toContain("[meter] step 1");
    expect(line1).toContain("512k auto-compact (32%, 1.05M max)");
    expect(line1).toContain("CP #1");

    // invocationNum=2..5 with no new spike stay silent (interval=5 steps after step 1)
    for (const inv of [2, 3, 4, 5]) {
      expect(
        runHook(hookPath, {
          conversationId: "agy_conv_1",
          transcriptPath,
          invocationNum: inv,
        }),
      ).toEqual({});
    }

    // invocationNum=6 hits cadence interval (5 steps since step 1) and emits
    const out6 = runHook(hookPath, {
      conversationId: "agy_conv_1",
      transcriptPath,
      invocationNum: 6,
    });
    const steps6 = out6.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
    expect(steps6[0]!.systemMessage.systemMessage).toContain("[meter] step 6");
  });

  it("tracks agy cadence across short multi-turn conversations and emits high-context checkpoint cues", () => {
    // Turn 1 invocationNum=0 with 0 tokens stays silent.
    writeSession("agy_multi", {
      providerId: "antigravity-plus",
      modelContextWindow: 1_048_576,
      effectiveCeilingTokens: 512_000,
      usedTokens: 0,
      cachedInputTokens: 0,
      checkpointCount: 0,
      meterStepInterval: 3,
    });
    expect(
      runHook(hookPath, { conversationId: "agy_multi", invocationNum: 0 }),
    ).toEqual({});

    // Turn 1 step 1 accrues 100k tokens -> initial 20k spike emits step 1 (below 65% -> no cue).
    writeSession("agy_multi", {
      providerId: "antigravity-plus",
      modelContextWindow: 1_048_576,
      effectiveCeilingTokens: 512_000,
      usedTokens: 100_000,
      cachedInputTokens: 80_000,
      checkpointCount: 0,
      meterStepInterval: 3,
    });
    const t1 = runHook(hookPath, { conversationId: "agy_multi", invocationNum: 1 });
    const t1Line = (t1.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]!
      .systemMessage.systemMessage;
    expect(t1Line).toContain("[meter] step 1");
    expect(t1Line).not.toContain("freehand_checkpoint");

    // Turn 1 step 2 -> stepsSinceEmit=1 (silent)
    expect(runHook(hookPath, { conversationId: "agy_multi", invocationNum: 2 })).toEqual({});

    // Turn 2 starts fresh at invocationNum=0 -> stepsSinceEmit=2 (silent)
    expect(runHook(hookPath, { conversationId: "agy_multi", invocationNum: 0 })).toEqual({});

    // Turn 2 step 1 -> stepsSinceEmit=3 hits interval across turn boundary -> emits step 4!
    const t2 = runHook(hookPath, { conversationId: "agy_multi", invocationNum: 1 });
    const t2Line = (t2.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]!
      .systemMessage.systemMessage;
    expect(t2Line).toContain("[meter] step 4");

    // Crossing default 400k threshold emits soft checkpoint cue even with <20k delta and <interval steps.
    writeSession("agy_multi", {
      providerId: "antigravity-plus",
      modelContextWindow: 1_048_576,
      effectiveCeilingTokens: 512_000,
      usedTokens: 390_000, // 76%, below 400k default
      cachedInputTokens: 360_000,
      checkpointCount: 0,
      meterStepInterval: 5,
    });
    // Jump from 100k -> 390k triggers 20k spike (below 400k -> still no cue).
    const pre400k = runHook(hookPath, { conversationId: "agy_multi", invocationNum: 2 });
    const pre400kLine = (pre400k.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]!
      .systemMessage.systemMessage;
    expect(pre400kLine).toContain("(76%, 1.05M max)");
    expect(pre400kLine).not.toContain("freehand_checkpoint");

    // Small +10k step crosses 400k default -> immediate cue band transition emit!
    writeSession("agy_multi", {
      providerId: "antigravity-plus",
      modelContextWindow: 1_048_576,
      effectiveCeilingTokens: 512_000,
      usedTokens: 400_000,
      cachedInputTokens: 370_000,
      checkpointCount: 0,
      meterStepInterval: 5,
    });
    const at400k = runHook(hookPath, { conversationId: "agy_multi", invocationNum: 3 });
    const at400kLine = (at400k.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]!
      .systemMessage.systemMessage;
    expect(at400kLine).toContain("call freehand_checkpoint at next clean boundary");

    // Another small +10k step at 410k stays in band 1 -> silent until cadence/spike/urgent.
    writeSession("agy_multi", {
      providerId: "antigravity-plus",
      modelContextWindow: 1_048_576,
      effectiveCeilingTokens: 512_000,
      usedTokens: 410_000,
      cachedInputTokens: 380_000,
      checkpointCount: 0,
      meterStepInterval: 5,
    });
    expect(runHook(hookPath, { conversationId: "agy_multi", invocationNum: 4 })).toEqual({});

    // Crossing urgent ceiling (465k / 512k = 91%, clamped to 90% of 512k = 460.8k) emits urgent checkpoint cue.
    writeSession("agy_multi", {
      providerId: "antigravity-plus",
      modelContextWindow: 1_048_576,
      effectiveCeilingTokens: 512_000,
      usedTokens: 465_000,
      cachedInputTokens: 430_000,
      checkpointCount: 0,
      meterStepInterval: 5,
    });
    const atUrgent = runHook(hookPath, { conversationId: "agy_multi", invocationNum: 5 });
    const atUrgentLine = (atUrgent.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]!
      .systemMessage.systemMessage;
    expect(atUrgentLine).toContain("nearing auto-compact — call freehand_checkpoint before new work");

    // Side chats / small models / unattached sessions (canCheckpoint: false) omit the cue even at 85%.
    writeSession("agy_readonly", {
      providerId: "antigravity-plus",
      modelContextWindow: 1_048_576,
      effectiveCeilingTokens: 512_000,
      usedTokens: 435_000,
      cachedInputTokens: 400_000,
      checkpointCount: 0,
      meterStepInterval: 1,
      canCheckpoint: false,
    });
    const roOut = runHook(hookPath, { conversationId: "agy_readonly", invocationNum: 1 });
    const roLine = (roOut.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]!
      .systemMessage.systemMessage;
    expect(roLine).toContain("(85%, 1.05M max)");
    expect(roLine).not.toContain("freehand_checkpoint");
  });

  it("supports custom checkpointThreshold token targets (e.g. 400k), smaller-window safety clamping, and off mode", () => {
    // 1. "400k" on 512k Antigravity: silent cue at 350k (68%), soft cue at 400k (78%), urgent cue at 465k (91%)
    writeSession("agy_400k", {
      providerId: "antigravity-plus",
      modelContextWindow: 1_048_576,
      effectiveCeilingTokens: 512_000,
      usedTokens: 350_000,
      cachedInputTokens: 330_000,
      checkpointCount: 0,
      meterStepInterval: 5,
      checkpointThreshold: "400k",
    });
    const at350 = runHook(hookPath, { conversationId: "agy_400k", invocationNum: 1 });
    const at350Line = (at350.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]!
      .systemMessage.systemMessage;
    expect(at350Line).toContain("(68%, 1.05M max)");
    expect(at350Line).not.toContain("freehand_checkpoint");

    writeSession("agy_400k", {
      providerId: "antigravity-plus",
      modelContextWindow: 1_048_576,
      effectiveCeilingTokens: 512_000,
      usedTokens: 400_000,
      cachedInputTokens: 380_000,
      checkpointCount: 0,
      meterStepInterval: 5,
      checkpointThreshold: "400k",
    });
    const at400 = runHook(hookPath, { conversationId: "agy_400k", invocationNum: 2 });
    const at400Line = (at400.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]!
      .systemMessage.systemMessage;
    expect(at400Line).toContain("call freehand_checkpoint at next clean boundary");

    writeSession("agy_400k", {
      providerId: "antigravity-plus",
      modelContextWindow: 1_048_576,
      effectiveCeilingTokens: 512_000,
      usedTokens: 465_000,
      cachedInputTokens: 440_000,
      checkpointCount: 0,
      meterStepInterval: 5,
      checkpointThreshold: "400k",
    });
    const at465 = runHook(hookPath, { conversationId: "agy_400k", invocationNum: 3 });
    const at465Line = (at465.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]!
      .systemMessage.systemMessage;
    expect(at465Line).toContain("nearing auto-compact — call freehand_checkpoint before new work");

    // 2. "400k" on 1M Claude (967k ceiling): fires at 400k (41%) and uses "past checkpoint target" at 485k (50%)
    writeSession("cc_400k", {
      providerId: "claude-code",
      modelContextWindow: 1_000_000,
      effectiveCeilingTokens: 967_000,
      usedTokens: 485_000,
      cachedInputTokens: 450_000,
      checkpointCount: 0,
      meterStepInterval: 1,
      checkpointThreshold: "400k",
    });
    const ccOut = runHook(hookPath, {
      session_id: "cc_400k",
      transcript_path: null,
      tool_response: "ok",
    });
    const ccLine = (ccOut.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(ccLine).toContain("past checkpoint target — call freehand_checkpoint before new work");

    // 3. "400k" on smaller 258.4k Codex window: clamps safely to 85% (219.6k) so smaller windows stay protected
    writeSession("codex_clamped", {
      providerId: "codex",
      modelContextWindow: 258_400,
      effectiveCeilingTokens: 258_400,
      usedTokens: 222_000, // 86%
      cachedInputTokens: 200_000,
      checkpointCount: 0,
      meterStepInterval: 1,
      checkpointThreshold: "400k",
    });
    const codexOut = runHook(hookPath, {
      session_id: "codex_clamped",
      transcript_path: null,
      tool_response: "ok",
    });
    const codexLine = (codexOut.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(codexLine).toContain("call freehand_checkpoint at next clean boundary");

    // 4. "off" disables cues even at 90%
    writeSession("agy_off", {
      providerId: "antigravity-plus",
      modelContextWindow: 1_048_576,
      effectiveCeilingTokens: 512_000,
      usedTokens: 460_000,
      cachedInputTokens: 440_000,
      checkpointCount: 0,
      meterStepInterval: 1,
      checkpointThreshold: "off",
    });
    const offOut = runHook(hookPath, { conversationId: "agy_off", invocationNum: 1 });
    const offLine = (offOut.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]!
      .systemMessage.systemMessage;
    expect(offLine).toContain("(90%, 1.05M max)");
    expect(offLine).not.toContain("freehand_checkpoint");
  });

  it("handles claude-code PostToolUse with deterministic parallel-batch deduplication", () => {
    writeSession("cc_sess_1", {
      providerId: "claude-code",
      modelContextWindow: 1_000_000,
      effectiveCeilingTokens: 967_000,
      checkpointCount: 2,
      meterStepInterval: 2,
    });

    const transcriptPath = path.join(tmpDir, "cc-transcript.jsonl");
    const assistant1 = JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 70_000,
          cache_creation_input_tokens: 1_000,
          output_tokens: 1_300,
        },
      },
    });
    const toolRes1 = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", content: "small output" }],
      },
    });
    fs.writeFileSync(transcriptPath, `${assistant1}\n${toolRes1}\n`);

    // First PostToolUse: base=73,300 -> spike (>=20k over 0) emits once at step 1
    const first = runHook(hookPath, {
      session_id: "cc_sess_1",
      transcript_path: transcriptPath,
      tool_response: "small output",
    });
    const hookOut1 = first.hookSpecificOutput as {
      hookEventName: string;
      additionalContext: string;
    };
    expect(hookOut1.hookEventName).toBe("PostToolUse");
    expect(hookOut1.additionalContext).toContain("[meter] step 1");
    expect(hookOut1.additionalContext).toContain("CP #2");

    // Second & third parallel tool calls in same batch share the SAME base=73,300 -> suppressed!
    expect(
      runHook(hookPath, {
        session_id: "cc_sess_1",
        transcript_path: transcriptPath,
        tool_response: "parallel result 2",
      }),
    ).toEqual({});
    expect(
      runHook(hookPath, {
        session_id: "cc_sess_1",
        transcript_path: transcriptPath,
        tool_response: "parallel result 3",
      }),
    ).toEqual({});

    // Next model turn advances base to 76,000 -> stepCount=2, stepsSinceEmit=1 (< interval 2)
    const assistant2 = JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        usage: {
          input_tokens: 1_500,
          cache_read_input_tokens: 72_000,
          cache_creation_input_tokens: 1_000,
          output_tokens: 1_500,
        },
      },
    });
    fs.appendFileSync(transcriptPath, `${assistant2}\n${toolRes1}\n`);
    expect(
      runHook(hookPath, {
        session_id: "cc_sess_1",
        transcript_path: transcriptPath,
      }),
    ).toEqual({});

    // Third model turn advances base to 79,000 -> stepCount=3, stepsSinceEmit=2 (hits interval 2!)
    const assistant3 = JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        usage: {
          input_tokens: 2_000,
          cache_read_input_tokens: 74_500,
          cache_creation_input_tokens: 1_000,
          output_tokens: 1_500,
        },
      },
    });
    fs.appendFileSync(transcriptPath, `${assistant3}\n${toolRes1}\n`);
    const emitted = runHook(hookPath, {
      session_id: "cc_sess_1",
      transcript_path: transcriptPath,
    });
    const hookOut3 = emitted.hookSpecificOutput as { additionalContext: string };
    expect(hookOut3.additionalContext).toContain("[meter] step 3");
  });

  it("handles codex PostToolUse with pendingDeltaTokens burst spike accumulation", () => {
    // base === 0 skips emission
    writeSession("codex_zero", {
      providerId: "codex",
      modelContextWindow: 258_400,
      effectiveCeilingTokens: 258_400,
      usedTokens: 0,
      cachedInputTokens: 0,
      meterStepInterval: 5,
    });
    expect(
      runHook(hookPath, {
        session_id: "codex_zero",
        transcript_path: null,
        tool_response: "hello",
      }),
    ).toEqual({});

    // Non-zero base with burst accumulation across calls at the same base (including Codex's nullable transcript_path: null)
    writeSession("codex_1", {
      providerId: "codex",
      modelContextWindow: 258_400,
      effectiveCeilingTokens: 258_400,
      usedTokens: 50_000,
      cachedInputTokens: 45_000,
      checkpointCount: 0,
      meterStepInterval: 5,
    });

    // Call 1 emits due to initial jump from 0 -> 50k
    const c1 = runHook(hookPath, {
      session_id: "codex_1",
      transcript_path: null,
      tool_response: "small",
    });
    expect((c1.hookSpecificOutput as { additionalContext: string }).additionalContext).toContain(
      "[meter] step 1",
    );

    // Call 2 same base, +12k tokens (48k bytes) -> below 20k spike threshold
    expect(
      runHook(hookPath, {
        session_id: "codex_1",
        tool_response: "B".repeat(48_000),
      }),
    ).toEqual({});

    // Call 3 same base, +12k more tokens -> accumulated pendingDeltaTokens ~24k >= 20k -> emits!
    const c3 = runHook(hookPath, {
      session_id: "codex_1",
      tool_response: "C".repeat(48_000),
    });
    const line3 = (c3.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(line3).toContain("[meter] step 1");
    expect(line3).toContain("ctx 74k / 258.4k (29%)");

    // Base advances on next turn -> pendingDeltaTokens resets to just this response
    writeSession("codex_1", {
      providerId: "codex",
      modelContextWindow: 258_400,
      effectiveCeilingTokens: 258_400,
      usedTokens: 80_000,
      cachedInputTokens: 70_000,
      checkpointCount: 0,
      meterStepInterval: 5,
    });
    expect(
      runHook(hookPath, {
        session_id: "codex_1",
        tool_response: "tiny",
      }),
    ).toEqual({});
  });

  it("reads top-level model_auto_compact_token_limit from CODEX_HOME/config.toml while ignoring nested tables", () => {
    const codexHome = path.join(tmpDir, "codex-custom");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      [
        "# User Codex config",
        "model_auto_compact_token_limit = 180_000 # compact early",
        "",
        "[profiles.other]",
        "model_auto_compact_token_limit = 90_000",
      ].join("\n"),
    );

    writeSession("codex_cfg", {
      providerId: "codex",
      modelContextWindow: 258_400,
      effectiveCeilingTokens: 258_400,
      usedTokens: 74_000,
      cachedInputTokens: 60_000,
      checkpointCount: 0,
      meterStepInterval: 1,
    });

    const out = runHook(
      hookPath,
      { session_id: "codex_cfg", transcript_path: null, tool_response: "ok" },
      { CODEX_HOME: codexHome },
    );
    const line = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(line).toContain("ctx 74k / 180k auto-compact (41%, 258.4k max)");

    // Nested profile value alone (without top-level key) is ignored.
    const nestedHome = path.join(tmpDir, "codex-nested");
    fs.mkdirSync(nestedHome, { recursive: true });
    fs.writeFileSync(
      path.join(nestedHome, "config.toml"),
      ["[profiles.other]", "model_auto_compact_token_limit = 90_000"].join("\n"),
    );
    writeSession("codex_nested", {
      providerId: "codex",
      modelContextWindow: 258_400,
      effectiveCeilingTokens: 258_400,
      usedTokens: 74_000,
      cachedInputTokens: 60_000,
      checkpointCount: 0,
      meterStepInterval: 1,
    });
    const outNested = runHook(
      hookPath,
      { session_id: "codex_nested", transcript_path: null, tool_response: "ok" },
      { CODEX_HOME: nestedHome },
    );
    expect((outNested.hookSpecificOutput as { additionalContext: string }).additionalContext).toContain(
      "ctx 74k / 258.4k (29%)",
    );
  });
});

describe("Pi and OMP bb-freehand.js passive meter extension", () => {
  let tmpDir: string;
  let sessionsDir: string;
  let extPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-pi-omp-test-"));
    sessionsDir = path.join(tmpDir, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    extPath = path.join(tmpDir, "bb-freehand.js");
    fs.writeFileSync(extPath, buildPiOmpExtensionSource(sessionsDir), { mode: 0o644 });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeSession(sessionKey: string, overrides: Record<string, unknown> = {}) {
    const base = {
      threadId: "thr_pi_1",
      providerId: "pi",
      model: "claude-sonnet-4-5",
      modelContextWindow: 200_000,
      effectiveCeilingTokens: 200_000,
      usedTokens: 40_000,
      cachedInputTokens: 32_000,
      checkpointCount: 2,
      compactionGen: 0,
      turnStartedAtMs: Date.now() - 45_000,
      updatedAtMs: Date.now(),
      meterStepInterval: 2,
      ...overrides,
    };
    fs.writeFileSync(path.join(sessionsDir, `${sessionKey}.json`), JSON.stringify(base));
  }

  it("matches Pi sessions by sessionFile basename and OMP sessions by sessionId while skipping untracked/nested/checkpoint calls", () => {
    writeSession("thr_pi_1", { meterStepInterval: 2 });
    writeSession("01a278e1-omp-acp-session", {
      providerId: "acp-omp",
      checkpointCount: 0,
      meterStepInterval: 5,
    });

    const driverPath = path.join(tmpDir, "run-ext-driver.mjs");
    fs.writeFileSync(
      driverPath,
      `import ext from "./bb-freehand.js";

function createHarness() {
  const handlers = new Map();
  ext({
    on(ev, fn) {
      const list = handlers.get(ev) ?? [];
      list.push(fn);
      handlers.set(ev, list);
    },
  });
  return {
    emit(ev, event = {}, ctx = {}) {
      let last;
      for (const fn of handlers.get(ev) ?? []) {
        last = fn(event, ctx);
      }
      return last;
    },
  };
}

const h = createHarness();

// 1. Untracked standalone CLI session -> undefined
h.emit("turn_start");
const untracked = h.emit(
  "tool_result",
  { toolName: "bash", content: [{ type: "text", text: "ok" }] },
  {
    sessionManager: {
      getSessionId: () => "standalone_uuid",
      getSessionFile: () => "/tmp/sessions/standalone_uuid.jsonl",
    },
    getContextUsage: () => ({ tokens: 50_000, contextWindow: 200_000 }),
  },
);

const piCtx = {
  sessionManager: {
    getSessionId: () => "01a278e1-internal-pi-uuid",
    getSessionFile: () => "/tmp/pi-bridge-sessions/thr_pi_1.jsonl",
    getBranch: () => [
      {
        message: {
          role: "assistant",
          usage: { input: 5_000, cacheRead: 40_000, cacheWrite: 1_000, output: 1_000 },
        },
      },
    ],
  },
  getContextUsage: () => ({ tokens: 47_000, contextWindow: 200_000 }),
};

const nested = h.emit(
  "tool_result",
  { toolName: "read", parentToolCallId: "call_parent", content: [{ type: "text", text: "nested" }] },
  piCtx,
);
const checkpointCall = h.emit(
  "tool_result",
  { toolName: "mcp__bb-bridge__freehand_checkpoint", content: [{ type: "text", text: "staged" }] },
  piCtx,
);

h.emit("turn_start");
const res1 = h.emit(
  "tool_result",
  {
    toolName: "mcp__bb-bridge__notes_read",
    content: [{ type: "text", text: "note body" }],
    structuredContent: { id: "note_1" },
  },
  piCtx,
);
const parallelSibling = h.emit(
  "tool_result",
  { toolName: "read", content: [{ type: "text", text: "sibling parallel read" }] },
  piCtx,
);

h.emit("turn_start");
const res2 = h.emit(
  "tool_result",
  { toolName: "bash", content: [{ type: "text", text: "ls" }] },
  { ...piCtx, getContextUsage: () => ({ tokens: 49_000, contextWindow: 200_000 }) },
);

h.emit("turn_start");
const res3 = h.emit(
  "tool_result",
  { toolName: "bash", content: [{ type: "text", text: "pwd" }] },
  { ...piCtx, getContextUsage: () => ({ tokens: 51_000, contextWindow: 200_000 }) },
);

const hOmp = createHarness();
hOmp.emit("turn_start");
const ompRes = hOmp.emit(
  "tool_result",
  { toolName: "grep", content: [{ type: "text", text: "match" }] },
  {
    sessionManager: {
      getSessionId: () => "01a278e1-omp-acp-session",
      getSessionFile: () =>
        "/home/user/.omp/agent/sessions/proj/2026-12-15T08-45-48-372Z_01a278e1-omp-acp-session.jsonl",
    },
    getContextUsage: () => ({ tokens: 25_000, contextWindow: 200_000 }),
  },
);

process.stdout.write(
  JSON.stringify({
    untracked: untracked ?? null,
    nested: nested ?? null,
    checkpointCall: checkpointCall ?? null,
    res1,
    parallelSibling: parallelSibling ?? null,
    res2: res2 ?? null,
    res3,
    ompRes,
  }),
);
`,
    );

    const proc = spawnSync(process.execPath, [driverPath], {
      encoding: "utf8",
      timeout: 5_000,
    });
    expect(proc.status).toBe(0);
    expect(proc.stderr).toBe("");

    const out = JSON.parse(proc.stdout) as {
      untracked: null;
      nested: null;
      checkpointCall: null;
      res1: { content: Array<{ type: string; text: string }>; structuredContent?: unknown };
      parallelSibling: null;
      res2: null;
      res3: { content: Array<{ type: string; text: string }> };
      ompRes: { content: Array<{ type: string; text: string }> };
    };

    expect(out.untracked).toBeNull();
    expect(out.nested).toBeNull();
    expect(out.checkpointCall).toBeNull();
    expect(out.res1.structuredContent).toEqual({ id: "note_1" });
    expect(out.res1.content).toHaveLength(2);
    expect(out.res1.content[1]?.text).toContain(
      "[meter] step 1 | ctx 47k / 183.6k auto-compact (26%, 200k max) | cached 85% | CP #2",
    );
    expect(out.parallelSibling).toBeNull();
    expect(out.res2).toBeNull();
    expect(out.res3.content[1]?.text).toContain(
      "[meter] step 3 | ctx 51k / 183.6k auto-compact (28%, 200k max)",
    );
    expect(out.ompRes.content[1]?.text).toContain("[meter] step 1 | ctx 25k / 200k (13%)");
  });

  it("resolves Pi compaction settings.json reserves and OMP getContextBreakdown thresholdTokens", () => {
    const piAgentDir = path.join(tmpDir, "pi-agent");
    const piExtDir = path.join(piAgentDir, "extensions");
    const projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(piExtDir, { recursive: true });
    fs.mkdirSync(path.join(projectDir, ".pi"), { recursive: true });

    const piExtPath = path.join(piExtDir, "bb-freehand.js");
    fs.writeFileSync(piExtPath, buildPiOmpExtensionSource(sessionsDir), { mode: 0o644 });

    fs.writeFileSync(
      path.join(piAgentDir, "settings.json"),
      JSON.stringify({
        compaction: {
          enabled: true,
          reserveTokens: 40_000,
          modelOverrides: {
            "anthropic/claude-sonnet-4-5": { reserveTokens: 60_000 },
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(projectDir, ".pi", "settings.json"),
      JSON.stringify({ compaction: { enabled: false } }),
    );

    writeSession("pi_override", {
      providerId: "pi",
      modelContextWindow: 200_000,
      effectiveCeilingTokens: 200_000,
      meterStepInterval: 1,
    });
    writeSession("pi_disabled", {
      providerId: "pi",
      modelContextWindow: 200_000,
      effectiveCeilingTokens: 200_000,
      meterStepInterval: 1,
    });
    writeSession("omp_bd", {
      providerId: "acp-omp",
      modelContextWindow: 200_000,
      effectiveCeilingTokens: 200_000,
      meterStepInterval: 1,
    });
    writeSession("omp_off", {
      providerId: "acp-omp",
      modelContextWindow: 200_000,
      effectiveCeilingTokens: 200_000,
      meterStepInterval: 1,
    });

    const driverPath = path.join(tmpDir, "ceilings-driver.mjs");
    fs.writeFileSync(
      driverPath,
      `import ext from ${JSON.stringify(piExtPath)};

function createHarness() {
  const handlers = new Map();
  ext({
    on(ev, fn) {
      const list = handlers.get(ev) ?? [];
      list.push(fn);
      handlers.set(ev, list);
    },
  });
  return {
    emit(ev, event = {}, ctx = {}) {
      let last;
      for (const fn of handlers.get(ev) ?? []) {
        last = fn(event, ctx);
      }
      return last;
    },
  };
}

// Pi model override reserveTokens: 60_000 -> 140k auto-compact
const hPi = createHarness();
hPi.emit("turn_start");
const piOverride = hPi.emit(
  "tool_result",
  { toolName: "bash", content: [] },
  {
    model: { provider: "anthropic", id: "claude-sonnet-4-5" },
    sessionManager: {
      getSessionId: () => "pi_override",
      getSessionFile: () => "/tmp/pi_override.jsonl",
      getBranch: () => [],
    },
    getContextUsage: () => ({ tokens: 70_000, contextWindow: 200_000 }),
  },
);

// Pi project settings.json compaction.enabled=false -> full 200k window
const hPiOff = createHarness();
hPiOff.emit("turn_start");
const piDisabled = hPiOff.emit(
  "tool_result",
  { toolName: "bash", content: [] },
  {
    cwd: ${JSON.stringify(projectDir)},
    model: { provider: "anthropic", id: "claude-sonnet-4-5" },
    sessionManager: {
      getSessionId: () => "pi_disabled",
      getSessionFile: () => "/tmp/pi_disabled.jsonl",
      getBranch: () => [],
    },
    getContextUsage: () => ({ tokens: 70_000, contextWindow: 200_000 }),
  },
);

// OMP getContextBreakdown() returns thresholdTokens: 160_000
const hOmp = createHarness();
const ompCtx = {
  sessionManager: {
    getSessionId: () => "omp_bd",
    getSessionFile: () => "/tmp/omp_bd.jsonl",
    getBranch: () => [],
  },
  getContextUsage: () => ({ tokens: 80_000, contextWindow: 200_000 }),
  getContextBreakdown: async () => ({ contextWindow: 200_000, thresholdTokens: 160_000 }),
};
hOmp.emit("turn_start", {}, ompCtx);
await new Promise((r) => setTimeout(r, 10));
const ompThreshold = hOmp.emit("tool_result", { toolName: "bash", content: [] }, ompCtx);

// OMP getContextBreakdown() with compaction off (thresholdTokens omitted) -> full 200k window
const hOmpOff = createHarness();
const ompOffCtx = {
  sessionManager: {
    getSessionId: () => "omp_off",
    getSessionFile: () => "/tmp/omp_off.jsonl",
    getBranch: () => [],
  },
  getContextUsage: () => ({ tokens: 80_000, contextWindow: 200_000 }),
  getContextBreakdown: async () => ({ contextWindow: 200_000 }),
};
hOmpOff.emit("turn_start", {}, ompOffCtx);
await new Promise((r) => setTimeout(r, 10));
const ompOff = hOmpOff.emit("tool_result", { toolName: "bash", content: [] }, ompOffCtx);

process.stdout.write(
  JSON.stringify({
    piOverride: piOverride?.content?.[0]?.text ?? null,
    piDisabled: piDisabled?.content?.[0]?.text ?? null,
    ompThreshold: ompThreshold?.content?.[0]?.text ?? null,
    ompOff: ompOff?.content?.[0]?.text ?? null,
  }),
);
`,
    );

    const proc = spawnSync(process.execPath, [driverPath], {
      encoding: "utf8",
      timeout: 5_000,
    });
    expect(proc.status).toBe(0);
    expect(proc.stderr).toBe("");
    const out = JSON.parse(proc.stdout) as {
      piOverride: string;
      piDisabled: string;
      ompThreshold: string;
      ompOff: string;
    };
    expect(out.piOverride).toContain("ctx 70k / 140k auto-compact (50%, 200k max)");
    expect(out.piDisabled).toContain("ctx 70k / 200k (35%)");
    expect(out.ompThreshold).toContain("ctx 80k / 160k auto-compact (50%, 200k max)");
    expect(out.ompOff).toContain("ctx 80k / 200k (40%)");
  });

  it("emits exact character-for-character formatMeterLine parity across meter-hook.mjs and bb-freehand.js", () => {
    const hookPath = path.join(tmpDir, "meter-hook.mjs");
    fs.writeFileSync(hookPath, METER_HOOK_SOURCE, { mode: 0o700 });

    const cases = [
      {
        key: "parity_autocompact",
        usedTokens: 165_500,
        effectiveCeilingTokens: 512_000,
        modelContextWindow: 1_048_576,
        cachedInputTokens: 130_000,
        checkpointCount: 2,
        elapsedMs: 0,
      },
      {
        key: "parity_percent",
        usedTokens: 74_000,
        effectiveCeilingTokens: 258_400,
        modelContextWindow: 258_400,
        cachedInputTokens: 90_000,
        checkpointCount: 0,
        elapsedMs: 126_000,
        canCheckpoint: true,
      },
      {
        key: "parity_soft_cue",
        usedTokens: 348_000,
        effectiveCeilingTokens: 512_000,
        modelContextWindow: 1_048_576,
        cachedInputTokens: 320_000,
        checkpointCount: 1,
        elapsedMs: 65_000,
        canCheckpoint: true,
      },
      {
        key: "parity_urgent_cue",
        usedTokens: 420_000,
        effectiveCeilingTokens: 512_000,
        modelContextWindow: 1_048_576,
        cachedInputTokens: 400_000,
        checkpointCount: 1,
        elapsedMs: 90_000,
        canCheckpoint: true,
      },
      {
        key: "parity_readonly_high",
        usedTokens: 420_000,
        effectiveCeilingTokens: 512_000,
        modelContextWindow: 1_048_576,
        cachedInputTokens: 400_000,
        checkpointCount: 1,
        elapsedMs: 90_000,
        canCheckpoint: false,
      },
      {
        key: "parity_token_target_urgent",
        usedTokens: 485_000,
        effectiveCeilingTokens: 967_000,
        modelContextWindow: 1_000_000,
        cachedInputTokens: 450_000,
        checkpointCount: 0,
        elapsedMs: 45_000,
        canCheckpoint: true,
        checkpointThreshold: "400k",
      },
      {
        key: "parity_threshold_off",
        usedTokens: 460_000,
        effectiveCeilingTokens: 512_000,
        modelContextWindow: 1_048_576,
        cachedInputTokens: 440_000,
        checkpointCount: 0,
        elapsedMs: 45_000,
        canCheckpoint: true,
        checkpointThreshold: "off",
      },
      {
        key: "parity_superseded_alert",
        usedTokens: 200_000,
        effectiveCeilingTokens: 512_000,
        modelContextWindow: 1_048_576,
        cachedInputTokens: 180_000,
        checkpointCount: 2,
        elapsedMs: 60_000,
        canCheckpoint: true,
        supersededAtSeq: 2761,
      },
      {
        key: "parity_staged_wakeup_alert",
        usedTokens: 200_000,
        effectiveCeilingTokens: 512_000,
        modelContextWindow: 1_048_576,
        cachedInputTokens: 180_000,
        checkpointCount: 2,
        elapsedMs: 60_000,
        canCheckpoint: true,
        stagedAtSeq: 268,
      },
      {
        key: "parity_readonly_ignores_alerts",
        usedTokens: 200_000,
        effectiveCeilingTokens: 512_000,
        modelContextWindow: 1_048_576,
        cachedInputTokens: 180_000,
        checkpointCount: 2,
        elapsedMs: 60_000,
        canCheckpoint: false,
        supersededAtSeq: 2761,
        stagedAtSeq: 268,
      },
    ];

    const driverLines: string[] = [
      `import ext from "./bb-freehand.js";`,
      `const results = {};`,
    ];

    for (const c of cases) {
      const turnStartedAtMs = c.elapsedMs > 0 ? Date.now() - c.elapsedMs : 0;
      const canCheckpoint = "canCheckpoint" in c ? c.canCheckpoint : true;
      const checkpointThreshold =
        "checkpointThreshold" in c ? c.checkpointThreshold : undefined;
      const stagedAtSeq = "stagedAtSeq" in c ? c.stagedAtSeq : undefined;
      const supersededAtSeq = "supersededAtSeq" in c ? c.supersededAtSeq : undefined;
      writeSession(c.key, {
        providerId: "antigravity-plus",
        usedTokens: c.usedTokens,
        effectiveCeilingTokens: c.effectiveCeilingTokens,
        modelContextWindow: c.modelContextWindow,
        cachedInputTokens: c.cachedInputTokens,
        checkpointCount: c.checkpointCount,
        turnStartedAtMs,
        meterStepInterval: 1,
        canCheckpoint,
        ...(checkpointThreshold !== undefined ? { checkpointThreshold } : {}),
        ...(stagedAtSeq !== undefined ? { stagedAtSeq } : {}),
        ...(supersededAtSeq !== undefined ? { supersededAtSeq } : {}),
      });

      const hookOut = runHook(hookPath, {
        conversationId: c.key,
        invocationNum: 1,
      });
      const hookLine = (
        hookOut.injectSteps as Array<{ systemMessage: { systemMessage: string } }>
      )[0]!.systemMessage.systemMessage;

      const expected = formatMeterLine({
        step: 1,
        usedTokens: c.usedTokens,
        effectiveCeilingTokens: c.effectiveCeilingTokens,
        modelContextWindow: c.modelContextWindow,
        cachedInputTokens: c.cachedInputTokens,
        checkpointCount: c.checkpointCount,
        elapsedMs: c.elapsedMs,
        canCheckpoint,
        ...(checkpointThreshold !== undefined ? { checkpointThreshold } : {}),
        ...(stagedAtSeq !== undefined ? { stagedAtSeq } : {}),
        ...(supersededAtSeq !== undefined ? { supersededAtSeq } : {}),
      });
      expect(hookLine).toBe(expected);

      // Write separate session key for bb-freehand.js so its .meter.json starts fresh
      const piKey = `${c.key}_pi`;
      writeSession(piKey, {
        providerId: "acp-omp",
        usedTokens: c.usedTokens,
        effectiveCeilingTokens: c.effectiveCeilingTokens,
        modelContextWindow: c.modelContextWindow,
        cachedInputTokens: c.cachedInputTokens,
        checkpointCount: c.checkpointCount,
        turnStartedAtMs,
        meterStepInterval: 1,
        canCheckpoint,
        ...(checkpointThreshold !== undefined ? { checkpointThreshold } : {}),
        ...(stagedAtSeq !== undefined ? { stagedAtSeq } : {}),
        ...(supersededAtSeq !== undefined ? { supersededAtSeq } : {}),
      });

      driverLines.push(`{
        const handlers = new Map();
        ext({ on(ev, fn) { handlers.set(ev, fn); } });
        handlers.get("turn_start")();
        const res = handlers.get("tool_result")(
          { toolName: "bash", content: [] },
          {
            sessionManager: {
              getSessionId: () => ${JSON.stringify(piKey)},
              getSessionFile: () => ${JSON.stringify(`/tmp/${piKey}.jsonl`)},
              getBranch: () => [],
            },
            getContextUsage: () => ({ tokens: ${c.usedTokens}, contextWindow: ${c.modelContextWindow} }),
          },
        );
        results[${JSON.stringify(c.key)}] = res?.content?.[0]?.text ?? null;
      }`);
    }

    driverLines.push(`process.stdout.write(JSON.stringify(results));`);
    const driverPath = path.join(tmpDir, "parity-driver.mjs");
    fs.writeFileSync(driverPath, driverLines.join("\n"));

    const proc = spawnSync(process.execPath, [driverPath], {
      encoding: "utf8",
      timeout: 5_000,
    });
    expect(proc.status).toBe(0);
    expect(proc.stderr).toBe("");
    const piResults = JSON.parse(proc.stdout) as Record<string, string | null>;

    for (const c of cases) {
      const canCheckpoint = "canCheckpoint" in c ? c.canCheckpoint : true;
      const checkpointThreshold =
        "checkpointThreshold" in c ? c.checkpointThreshold : undefined;
      const stagedAtSeq = "stagedAtSeq" in c ? c.stagedAtSeq : undefined;
      const supersededAtSeq = "supersededAtSeq" in c ? c.supersededAtSeq : undefined;
      const expected = formatMeterLine({
        step: 1,
        usedTokens: c.usedTokens,
        effectiveCeilingTokens: c.effectiveCeilingTokens,
        modelContextWindow: c.modelContextWindow,
        cachedInputTokens: c.cachedInputTokens,
        checkpointCount: c.checkpointCount,
        elapsedMs: c.elapsedMs,
        canCheckpoint,
        ...(checkpointThreshold !== undefined ? { checkpointThreshold } : {}),
        ...(stagedAtSeq !== undefined ? { stagedAtSeq } : {}),
        ...(supersededAtSeq !== undefined ? { supersededAtSeq } : {}),
      });
      expect(piResults[c.key]).toBe(expected);
    }
  });

  it("bypasses step cadence once to surface superseded and post-stage wakeup checkpoint alerts", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-meter-alerts-"));
    try {
      const hookPath = path.join(tmpDir, "meter-hook.mjs");
      const sessionsDir = path.join(tmpDir, "sessions");
      fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(hookPath, METER_HOOK_SOURCE, { mode: 0o700 });

      const writeAlertSession = (overrides: Record<string, unknown> = {}) => {
        fs.writeFileSync(
          path.join(sessionsDir, "agy_alert.json"),
          JSON.stringify({
            threadId: "thr_alert",
            providerId: "antigravity-plus",
            model: "gemini-4-neon",
            modelContextWindow: 1_048_576,
            effectiveCeilingTokens: 512_000,
            usedTokens: 200_000,
            cachedInputTokens: 180_000,
            checkpointCount: 2,
            compactionGen: 0,
            turnStartedAtMs: Date.now() - 60_000,
            updatedAtMs: Date.now(),
            meterStepInterval: 5,
            ...overrides,
          }),
        );
      };

      // Initial emit via 20k spike from 0 -> 200k.
      writeAlertSession();
      const first = runHook(hookPath, { conversationId: "agy_alert", invocationNum: 1 });
      expect((first as { injectSteps?: unknown[] }).injectSteps).toHaveLength(1);

      // Next step is normally throttled (interval 5, 0 delta).
      expect(runHook(hookPath, { conversationId: "agy_alert", invocationNum: 2 })).toEqual({});

      // Superseded staged checkpoint forces immediate emit on the very next step, then stays quiet.
      writeAlertSession({ supersededAtSeq: 2761 });
      const superseded = runHook(hookPath, { conversationId: "agy_alert", invocationNum: 3 }) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      const supLine = superseded.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
      expect(supLine).toContain(
        "prior staged checkpoint was cancelled by queued input — re-call freehand_checkpoint now",
      );
      expect(runHook(hookPath, { conversationId: "agy_alert", invocationNum: 4 })).toEqual({});

      // Post-stage wakeup reminder forces immediate emit once, then stays quiet.
      writeAlertSession({ stagedAtSeq: 268, supersededAtSeq: null });
      const staged = runHook(hookPath, { conversationId: "agy_alert", invocationNum: 5 }) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      const stagedLine = staged.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
      expect(stagedLine).toContain(
        "checkpoint already staged — finish turn now or re-call freehand_checkpoint to refresh brief",
      );
      expect(runHook(hookPath, { conversationId: "agy_alert", invocationNum: 6 })).toEqual({});

      // Clearing the alert resets deduplication state so a subsequent alert re-arms and fires again.
      writeAlertSession({ stagedAtSeq: null, supersededAtSeq: null });
      expect(runHook(hookPath, { conversationId: "agy_alert", invocationNum: 7 })).toEqual({});
      writeAlertSession({ supersededAtSeq: 2884 });
      const rearmed = runHook(hookPath, { conversationId: "agy_alert", invocationNum: 8 }) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      expect(rearmed.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(
        "prior staged checkpoint was cancelled by queued input — re-call freehand_checkpoint now",
      );

      // Read-only sessions (canCheckpoint: false) never bypass cadence or emit checkpoint alerts.
      writeAlertSession({ canCheckpoint: false, supersededAtSeq: 2999, stagedAtSeq: 3000 });
      expect(runHook(hookPath, { conversationId: "agy_alert", invocationNum: 9 })).toEqual({});

      // formatMeterLine parity check.
      expect(
        formatMeterLine({
          step: 3,
          usedTokens: 200_000,
          effectiveCeilingTokens: 512_000,
          modelContextWindow: 1_048_576,
          cachedInputTokens: 180_000,
          checkpointCount: 2,
          elapsedMs: 60_000,
          supersededAtSeq: 2761,
        }),
      ).toContain(
        "prior staged checkpoint was cancelled by queued input — re-call freehand_checkpoint now",
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
