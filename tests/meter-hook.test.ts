import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { METER_HOOK_SOURCE } from "../src/meter-hook-source.js";

function runHook(hookPath: string, payload: unknown): Record<string, unknown> {
  const proc = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 5_000,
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
    expect(line1).toContain("512k auto-compact (1.05M max)");
    expect(line1).toContain("CP #1");

    // invocationNum=2 with no new spike stays silent
    const out2 = runHook(hookPath, {
      conversationId: "agy_conv_1",
      transcriptPath,
      invocationNum: 2,
    });
    expect(out2).toEqual({});

    // invocationNum=5 hits cadence interval and emits
    const out5 = runHook(hookPath, {
      conversationId: "agy_conv_1",
      transcriptPath,
      invocationNum: 5,
    });
    const steps5 = out5.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
    expect(steps5[0]!.systemMessage.systemMessage).toContain("[meter] step 5");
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
});
