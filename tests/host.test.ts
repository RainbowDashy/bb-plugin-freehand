import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import hostEntry, {
  buildMeterHookCommand,
  isElectronExecPath,
  isValidFreehandHookCommand,
} from "../src/host.js";

describe("host.ts syncHooks, session registry, and reload-safe dispose", () => {
  let rootTmp: string;
  let dataDir: string;
  let tempDir: string;
  let geminiDir: string;
  let claudeDir: string;
  let codexHome: string;
  let piAgentDir: string;
  let ompAgentDir: string;

  beforeEach(() => {
    rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-host-test-"));
    dataDir = path.join(rootTmp, "host-data");
    tempDir = path.join(rootTmp, "host-tmp");
    geminiDir = path.join(rootTmp, "gemini");
    claudeDir = path.join(rootTmp, "claude");
    codexHome = path.join(rootTmp, "codex");
    piAgentDir = path.join(rootTmp, "pi-agent");
    ompAgentDir = path.join(rootTmp, "omp-agent");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    fs.mkdirSync(path.join(geminiDir, "config"), { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(piAgentDir, { recursive: true });
    fs.mkdirSync(ompAgentDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  it("idempotently installs & uninstalls hooks across agy, claude-code, and codex while preserving user config", async () => {
    // Seed pre-existing user hooks & settings in all three config files.
    const agyConfigPath = path.join(geminiDir, "config", "hooks.json");
    fs.writeFileSync(
      agyConfigPath,
      JSON.stringify({ "user-custom": { PreInvocation: [{ type: "command", command: "echo hi" }] } }),
    );

    const claudeConfigPath = path.join(claudeDir, "settings.json");
    fs.writeFileSync(
      claudeConfigPath,
      JSON.stringify({
        theme: "dark",
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre" }] }],
          PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo user-post" }] }],
        },
      }),
    );

    const codexConfigPath = path.join(codexHome, "hooks.json");
    fs.writeFileSync(
      codexConfigPath,
      JSON.stringify({
        hooks: {
          PostToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "echo codex-user" }] }],
        },
      }),
    );

    // Create one stale session (>7d old) and one fresh session.
    const sessionsDir = path.join(dataDir, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const staleFile = path.join(sessionsDir, "stale_session.json");
    const freshFile = path.join(sessionsDir, "fresh_session.json");
    fs.writeFileSync(staleFile, "{}");
    fs.writeFileSync(freshFile, "{}");
    const nineDaysAgo = new Date(Date.now() - 9 * 24 * 3600 * 1000);
    fs.utimesSync(staleFile, nineDaysAgo, nineDaysAgo);

    const harness = experimental_createHostEntryHarness(hostEntry, {
      experimental_paths: { dataDir, tempDir },
    });

    const dirs = {
      geminiDirs: [geminiDir],
      claudeDirs: [claudeDir],
      codexHomes: [codexHome],
      piAgentDirs: [piAgentDir],
      ompAgentDirs: [ompAgentDir],
    };

    const res1 = await harness.experimental_call("syncHooks", { enabled: true, ...dirs });
    expect(res1.hookPath).toBe(path.join(dataDir, "meter-hook.mjs"));
    expect(fs.existsSync(res1.hookPath)).toBe(true);
    expect(res1.sweptSessionFiles).toBe(1);
    expect(fs.existsSync(staleFile)).toBe(false);
    expect(fs.existsSync(freshFile)).toBe(true);

    // Calling syncHooks(enabled: true) a second time must be idempotent (no duplicate entries).
    await harness.experimental_call("syncHooks", { enabled: true, ...dirs });

    const expectedCmd = buildMeterHookCommand(process.execPath, res1.hookPath);

    const agyJson = JSON.parse(fs.readFileSync(agyConfigPath, "utf8"));
    expect(agyJson["user-custom"]).toBeDefined();
    expect(agyJson["bb-freehand"]).toEqual({
      PreInvocation: [{ type: "command", command: expectedCmd, timeout: 3 }],
    });

    const claudeJson = JSON.parse(fs.readFileSync(claudeConfigPath, "utf8"));
    expect(claudeJson.theme).toBe("dark");
    expect(claudeJson.hooks.PreToolUse).toHaveLength(1);
    expect(claudeJson.hooks.PostToolUse).toHaveLength(2);
    expect(claudeJson.hooks.PostToolUse[0].hooks[0].command).toBe("echo user-post");
    expect(claudeJson.hooks.PostToolUse[1].hooks[0].command).toBe(expectedCmd);

    const codexJson = JSON.parse(fs.readFileSync(codexConfigPath, "utf8"));
    expect(codexJson.hooks.PostToolUse).toHaveLength(2);
    expect(codexJson.hooks.PostToolUse[0].hooks[0].command).toBe("echo codex-user");
    expect(codexJson.hooks.PostToolUse[1].hooks[0].command).toBe(expectedCmd);

    const piExtPath = path.join(piAgentDir, "extensions", "bb-freehand.js");
    const ompExtPath = path.join(ompAgentDir, "extensions", "bb-freehand.js");
    expect(fs.existsSync(piExtPath)).toBe(true);
    expect(fs.existsSync(ompExtPath)).toBe(true);
    expect(fs.readFileSync(piExtPath, "utf8")).toContain("bbFreehandMeterExtension");

    const statusOn = await harness.experimental_call("getHooksStatus", dirs);
    expect(statusOn).toEqual({
      hookPath: res1.hookPath,
      hookFileExists: true,
      agyInstalled: true,
      claudeInstalled: true,
      codexInstalled: true,
      piInstalled: true,
      ompInstalled: true,
    });

    // dispose() must NEVER uninstall CLI hooks (idle eviction fires dispose() every 5m).
    await harness.experimental_dispose();
    const agyAfterDispose = JSON.parse(fs.readFileSync(agyConfigPath, "utf8"));
    expect(agyAfterDispose["bb-freehand"]).toBeDefined();
    expect(fs.existsSync(piExtPath)).toBe(true);
    expect(fs.existsSync(ompExtPath)).toBe(true);

    // Explicit syncHooks(enabled: false) cleanly strips ONLY FreeHand hooks.
    const harness2 = experimental_createHostEntryHarness(hostEntry, {
      experimental_paths: { dataDir, tempDir },
    });
    await harness2.experimental_call("syncHooks", { enabled: false, ...dirs });

    const agyAfterOff = JSON.parse(fs.readFileSync(agyConfigPath, "utf8"));
    expect(agyAfterOff["bb-freehand"]).toBeUndefined();
    expect(agyAfterOff["user-custom"]).toBeDefined();

    const claudeAfterOff = JSON.parse(fs.readFileSync(claudeConfigPath, "utf8"));
    expect(claudeAfterOff.theme).toBe("dark");
    expect(claudeAfterOff.hooks.PostToolUse).toHaveLength(1);
    expect(claudeAfterOff.hooks.PostToolUse[0].hooks[0].command).toBe("echo user-post");

    const codexAfterOff = JSON.parse(fs.readFileSync(codexConfigPath, "utf8"));
    expect(codexAfterOff.hooks.PostToolUse).toHaveLength(1);
    expect(codexAfterOff.hooks.PostToolUse[0].hooks[0].command).toBe("echo codex-user");

    expect(fs.existsSync(piExtPath)).toBe(false);
    expect(fs.existsSync(ompExtPath)).toBe(false);

    const statusOff = await harness2.experimental_call("getHooksStatus", dirs);
    expect(statusOff.agyInstalled).toBe(false);
    expect(statusOff.claudeInstalled).toBe(false);
    expect(statusOff.codexInstalled).toBe(false);
    expect(statusOff.piInstalled).toBe(false);
    expect(statusOff.ompInstalled).toBe(false);

    await harness2.experimental_dispose();
  });

  it("writes and deletes session snapshots safely", async () => {
    const harness = experimental_createHostEntryHarness(hostEntry, {
      experimental_paths: { dataDir, tempDir },
    });

    await harness.experimental_call("writeSession", {
      providerThreadId: "prov_123",
      session: {
        threadId: "thr_1",
        providerId: "codex",
        model: "gpt-5",
        modelContextWindow: 258_400,
        effectiveCeilingTokens: 258_400,
        usedTokens: 42_000,
        cachedInputTokens: 38_000,
        checkpointCount: 0,
        compactionGen: 0,
        turnStartedAtMs: 1_000,
        updatedAtMs: Date.now(),
        meterStepInterval: 5,
      },
    });

    const sessionFile = path.join(dataDir, "sessions", "prov_123.json");
    expect(fs.existsSync(sessionFile)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
    expect(parsed.usedTokens).toBe(42_000);

    const del = await harness.experimental_call("deleteSession", {
      providerThreadId: "prov_123",
    });
    expect(del.removed).toBe(1);
    expect(fs.existsSync(sessionFile)).toBe(false);

    await expect(
      harness.experimental_call("deleteSession", { providerThreadId: "../escape" }),
    ).rejects.toThrow(/Invalid providerThreadId/);

    await harness.experimental_dispose();
  });

  it("prefixes ELECTRON_RUN_AS_NODE=1 for Electron hosts, rejects legacy Electron commands in status, and heals them on sync", async () => {
    const macElectron = "/Applications/bb.app/Contents/MacOS/bb";
    const hookPath = path.join(dataDir, "meter-hook.mjs");

    expect(isElectronExecPath(macElectron, {} as NodeJS.ProcessVersions, {})).toBe(true);
    expect(
      isElectronExecPath("/usr/local/bin/node", { electron: "35.0.0" } as unknown as NodeJS.ProcessVersions, {}),
    ).toBe(true);
    expect(
      isElectronExecPath("/usr/local/bin/node", {} as NodeJS.ProcessVersions, { ELECTRON_RUN_AS_NODE: "1" }),
    ).toBe(true);
    expect(isElectronExecPath("/usr/local/bin/node", {} as NodeJS.ProcessVersions, {})).toBe(false);

    expect(buildMeterHookCommand(macElectron, hookPath, { isElectron: true, platform: "darwin" })).toBe(
      `env ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(macElectron)} ${JSON.stringify(hookPath)}`,
    );
    expect(buildMeterHookCommand("C:\\bb\\bb.exe", hookPath, { isElectron: true, platform: "win32" })).toBe(
      `set ELECTRON_RUN_AS_NODE=1&& ${JSON.stringify("C:\\bb\\bb.exe")} ${JSON.stringify(hookPath)}`,
    );
    expect(buildMeterHookCommand("/usr/local/bin/node", hookPath, { isElectron: false, platform: "linux" })).toBe(
      `${JSON.stringify("/usr/local/bin/node")} ${JSON.stringify(hookPath)}`,
    );

    const legacyBrokenCmd = `${JSON.stringify(macElectron)} ${JSON.stringify(hookPath)}`;
    const fixedElectronCmd = `env ELECTRON_RUN_AS_NODE=1 ${legacyBrokenCmd}`;
    expect(isValidFreehandHookCommand(legacyBrokenCmd, { isElectron: false })).toBe(false);
    expect(isValidFreehandHookCommand(fixedElectronCmd, { isElectron: true })).toBe(true);
    expect(
      isValidFreehandHookCommand(`${JSON.stringify("/usr/local/bin/node")} ${JSON.stringify(hookPath)}`, {
        isElectron: true,
      }),
    ).toBe(false);

    // Seed broken legacy Electron hooks across agy, claude, and codex.
    const agyConfigPath = path.join(geminiDir, "config", "hooks.json");
    const claudeConfigPath = path.join(claudeDir, "settings.json");
    const codexConfigPath = path.join(codexHome, "hooks.json");
    fs.writeFileSync(
      agyConfigPath,
      JSON.stringify({ "bb-freehand": { PreInvocation: [{ type: "command", command: legacyBrokenCmd, timeout: 3 }] } }),
    );
    fs.writeFileSync(
      claudeConfigPath,
      JSON.stringify({
        hooks: { PostToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: legacyBrokenCmd, timeout: 3 }] }] },
      }),
    );
    fs.writeFileSync(
      codexConfigPath,
      JSON.stringify({
        hooks: { PostToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: legacyBrokenCmd, timeout: 3 }] }] },
      }),
    );

    const harness = experimental_createHostEntryHarness(hostEntry, {
      experimental_paths: { dataDir, tempDir },
    });
    const dirs = {
      geminiDirs: [geminiDir],
      claudeDirs: [claudeDir],
      codexHomes: [codexHome],
      piAgentDirs: [piAgentDir],
      ompAgentDirs: [ompAgentDir],
    };

    // getHooksStatus must flag broken Electron commands as NOT installed.
    const staleStatus = await harness.experimental_call("getHooksStatus", dirs);
    expect(staleStatus.agyInstalled).toBe(false);
    expect(staleStatus.claudeInstalled).toBe(false);
    expect(staleStatus.codexInstalled).toBe(false);

    // syncHooks replaces all broken entries cleanly with the current working command.
    await harness.experimental_call("syncHooks", { enabled: true, ...dirs });
    const healedStatus = await harness.experimental_call("getHooksStatus", dirs);
    expect(healedStatus.agyInstalled).toBe(true);
    expect(healedStatus.claudeInstalled).toBe(true);
    expect(healedStatus.codexInstalled).toBe(true);

    await harness.experimental_dispose();
  });
});
