import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { hostContract } from "./contract.js";
import {
  METER_HOOK_SOURCE,
  buildPiOmpExtensionSource,
} from "./meter-hook-source.js";

const HOOK_FILENAME = "meter-hook.mjs";
const PI_OMP_EXTENSION_FILENAME = "bb-freehand.js";
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const AGY_HOOK_KEY = "bb-freehand";

function expandHome(rawDir: string): string {
  const trimmed = rawDir.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function uniqueExpandedDirs(dirs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of dirs) {
    if (!dir.trim()) continue;
    const expanded = expandHome(dir);
    if (!seen.has(expanded)) {
      seen.add(expanded);
      out.push(expanded);
    }
  }
  return out;
}

function assertSafeSessionId(providerThreadId: string): void {
  if (
    !providerThreadId ||
    providerThreadId.includes("/") ||
    providerThreadId.includes("\\") ||
    providerThreadId.includes("..")
  ) {
    throw new Error(`Invalid providerThreadId: ${providerThreadId}`);
  }
}

function writeFileAtomic(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, mode !== undefined ? { mode } : undefined);
  if (mode !== undefined) {
    fs.chmodSync(tmpPath, mode);
  }
  fs.renameSync(tmpPath, filePath);
}

function readJsonObject(filePath: string): { exists: boolean; data: Record<string, unknown> } {
  if (!fs.existsSync(filePath)) {
    return { exists: false, data: {} };
  }
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) {
    return { exists: true, data: {} };
  }
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return { exists: true, data: parsed as Record<string, unknown> };
}

function isFreehandHookCommand(command: unknown): boolean {
  return typeof command === "string" && command.includes(HOOK_FILENAME);
}

export function isElectronExecPath(
  execPath: string = process.execPath,
  versions: NodeJS.ProcessVersions = process.versions,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (typeof (versions as Record<string, string | undefined>).electron === "string") {
    return true;
  }
  if (env.ELECTRON_RUN_AS_NODE === "1") {
    return true;
  }
  return /\.app\/Contents\/MacOS\//.test(execPath);
}

export function buildMeterHookCommand(
  execPath: string,
  hookPath: string,
  options?: { isElectron?: boolean; platform?: NodeJS.Platform },
): string {
  const base = `${JSON.stringify(execPath)} ${JSON.stringify(hookPath)}`;
  const isElectron = options?.isElectron ?? isElectronExecPath(execPath);
  if (!isElectron) {
    return base;
  }
  const platform = options?.platform ?? process.platform;
  if (platform === "win32") {
    return `set ELECTRON_RUN_AS_NODE=1&& ${base}`;
  }
  return `env ELECTRON_RUN_AS_NODE=1 ${base}`;
}

export function isValidFreehandHookCommand(
  command: unknown,
  options?: { isElectron?: boolean },
): boolean {
  if (!isFreehandHookCommand(command)) return false;
  const cmd = command as string;
  const needsElectronEnv =
    (options?.isElectron ?? isElectronExecPath()) ||
    /\.app\/Contents\/MacOS\//.test(cmd);
  if (needsElectronEnv && !cmd.includes("ELECTRON_RUN_AS_NODE=1")) {
    return false;
  }
  return true;
}

function patchAgyHooksFile(configPath: string, enabled: boolean, command: string): boolean {
  const { exists, data } = readJsonObject(configPath);
  if (!enabled && !exists) return false;

  if (enabled) {
    data[AGY_HOOK_KEY] = {
      PreInvocation: [
        {
          type: "command",
          command,
          timeout: 3,
        },
      ],
    };
    writeFileAtomic(configPath, `${JSON.stringify(data, null, 2)}\n`);
    return true;
  }

  if (AGY_HOOK_KEY in data) {
    delete data[AGY_HOOK_KEY];
    writeFileAtomic(configPath, `${JSON.stringify(data, null, 2)}\n`);
    return true;
  }
  return false;
}

function isAgyHookInstalled(configPath: string): boolean {
  try {
    const { exists, data } = readJsonObject(configPath);
    if (!exists) return false;
    const entry = data[AGY_HOOK_KEY];
    if (typeof entry !== "object" || entry === null) return false;
    const pre = (entry as Record<string, unknown>).PreInvocation;
    if (!Array.isArray(pre)) return false;
    return pre.some(
      (h) =>
        typeof h === "object" &&
        h !== null &&
        isValidFreehandHookCommand((h as Record<string, unknown>).command),
    );
  } catch {
    return false;
  }
}

function stripFreehandFromPostToolUse(list: unknown[]): {
  cleaned: unknown[];
  removedAny: boolean;
} {
  let removedAny = false;
  const cleaned: unknown[] = [];

  for (const item of list) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      cleaned.push(item);
      continue;
    }
    const obj = item as Record<string, unknown>;
    if (Array.isArray(obj.hooks)) {
      const remainingHooks = obj.hooks.filter((h) => {
        const isOurs =
          typeof h === "object" &&
          h !== null &&
          isFreehandHookCommand((h as Record<string, unknown>).command);
        if (isOurs) removedAny = true;
        return !isOurs;
      });
      if (remainingHooks.length > 0) {
        cleaned.push({ ...obj, hooks: remainingHooks });
      }
      continue;
    }
    if (isFreehandHookCommand(obj.command)) {
      removedAny = true;
      continue;
    }
    cleaned.push(item);
  }

  return { cleaned, removedAny };
}

function patchPostToolUseFile(configPath: string, enabled: boolean, command: string): boolean {
  const { exists, data } = readJsonObject(configPath);
  if (!enabled && !exists) return false;

  const hooksObj =
    typeof data.hooks === "object" && data.hooks !== null && !Array.isArray(data.hooks)
      ? { ...(data.hooks as Record<string, unknown>) }
      : {};
  const existingPost = Array.isArray(hooksObj.PostToolUse) ? hooksObj.PostToolUse : [];
  const { cleaned, removedAny } = stripFreehandFromPostToolUse(existingPost);

  if (enabled) {
    cleaned.push({
      matcher: ".*",
      hooks: [
        {
          type: "command",
          command,
          timeout: 3,
        },
      ],
    });
    hooksObj.PostToolUse = cleaned;
    data.hooks = hooksObj;
    writeFileAtomic(configPath, `${JSON.stringify(data, null, 2)}\n`);
    return true;
  }

  if (!removedAny) return false;

  if (cleaned.length > 0) {
    hooksObj.PostToolUse = cleaned;
  } else {
    delete hooksObj.PostToolUse;
  }
  if (Object.keys(hooksObj).length > 0) {
    data.hooks = hooksObj;
  } else {
    delete data.hooks;
  }
  writeFileAtomic(configPath, `${JSON.stringify(data, null, 2)}\n`);
  return true;
}

function isPostToolUseHookInstalled(configPath: string): boolean {
  try {
    const { exists, data } = readJsonObject(configPath);
    if (!exists) return false;
    const hooksObj = data.hooks;
    if (typeof hooksObj !== "object" || hooksObj === null || Array.isArray(hooksObj)) {
      return false;
    }
    const post = (hooksObj as Record<string, unknown>).PostToolUse;
    if (!Array.isArray(post)) return false;
    return post.some((entry) => {
      if (typeof entry !== "object" || entry === null) return false;
      const obj = entry as Record<string, unknown>;
      if (Array.isArray(obj.hooks)) {
        return obj.hooks.some(
          (h) =>
            typeof h === "object" &&
            h !== null &&
            isValidFreehandHookCommand((h as Record<string, unknown>).command),
        );
      }
      return isValidFreehandHookCommand(obj.command);
    });
  } catch {
    return false;
  }
}

function expandOmpAgentDirs(dirs: readonly string[]): string[] {
  const out = uniqueExpandedDirs(dirs);
  const seen = new Set(out);
  const profilesRoot = path.join(os.homedir(), ".omp", "profiles");
  try {
    if (fs.existsSync(profilesRoot)) {
      for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[A-Za-z0-9_-]+$/.test(entry.name)) continue;
        const candidate = path.join(profilesRoot, entry.name, "agent");
        if (!seen.has(candidate)) {
          seen.add(candidate);
          out.push(candidate);
        }
      }
    }
  } catch {
    // Ignore unreadable profile directories.
  }
  return out;
}

function patchPiOmpExtensionFile(
  agentDir: string,
  enabled: boolean,
  extensionSource: string,
): string | null {
  const extPath = path.join(agentDir, "extensions", PI_OMP_EXTENSION_FILENAME);
  if (enabled) {
    writeFileAtomic(extPath, extensionSource, 0o644);
    return extPath;
  }
  if (!fs.existsSync(extPath)) {
    return null;
  }
  try {
    fs.unlinkSync(extPath);
    return extPath;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function isPiOmpExtensionInstalled(agentDir: string): boolean {
  try {
    const extPath = path.join(agentDir, "extensions", PI_OMP_EXTENSION_FILENAME);
    if (!fs.existsSync(extPath)) return false;
    const raw = fs.readFileSync(extPath, "utf8");
    return raw.includes("bbFreehandMeterExtension");
  } catch {
    return false;
  }
}

function sweepStaleSessionFiles(sessionsDir: string): number {
  if (!fs.existsSync(sessionsDir)) return 0;
  const cutoff = Date.now() - SESSION_TTL_MS;
  let swept = 0;
  for (const name of fs.readdirSync(sessionsDir)) {
    if (!name.endsWith(".json")) continue;
    const fullPath = path.join(sessionsDir, name);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isFile() && stat.mtimeMs < cutoff) {
        fs.unlinkSync(fullPath);
        swept += 1;
      }
    } catch {
      // Ignore files concurrently removed.
    }
  }
  return swept;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async syncHooks(
      { enabled, geminiDirs, claudeDirs, codexHomes, piAgentDirs, ompAgentDirs },
      context,
    ) {
      const dataDir = context.experimental_paths.dataDir;
      const hookPath = path.join(dataDir, HOOK_FILENAME);
      const sessionsDir = path.join(dataDir, "sessions");

      fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
      if (enabled) {
        writeFileAtomic(hookPath, METER_HOOK_SOURCE, 0o700);
      }

      const command = buildMeterHookCommand(process.execPath, hookPath);
      const piOmpSource = buildPiOmpExtensionSource(sessionsDir);

      const agyPaths: string[] = [];
      for (const dir of uniqueExpandedDirs(geminiDirs)) {
        const configPath = path.join(dir, "config", "hooks.json");
        if (patchAgyHooksFile(configPath, enabled, command)) {
          agyPaths.push(configPath);
        }
      }

      const claudePaths: string[] = [];
      for (const dir of uniqueExpandedDirs(claudeDirs)) {
        const configPath = path.join(dir, "settings.json");
        if (patchPostToolUseFile(configPath, enabled, command)) {
          claudePaths.push(configPath);
        }
      }

      const codexPaths: string[] = [];
      for (const dir of uniqueExpandedDirs(codexHomes)) {
        const configPath = path.join(dir, "hooks.json");
        if (patchPostToolUseFile(configPath, enabled, command)) {
          codexPaths.push(configPath);
        }
      }

      const piPaths: string[] = [];
      for (const dir of uniqueExpandedDirs(piAgentDirs)) {
        const extPath = patchPiOmpExtensionFile(dir, enabled, piOmpSource);
        if (extPath) {
          piPaths.push(extPath);
        }
      }

      const ompPaths: string[] = [];
      for (const dir of expandOmpAgentDirs(ompAgentDirs)) {
        const extPath = patchPiOmpExtensionFile(dir, enabled, piOmpSource);
        if (extPath) {
          ompPaths.push(extPath);
        }
      }

      const sweptSessionFiles = sweepStaleSessionFiles(sessionsDir);

      return {
        hookPath,
        agyPaths,
        claudePaths,
        codexPaths,
        piPaths,
        ompPaths,
        sweptSessionFiles,
      };
    },

    async writeSession({ providerThreadId, session }, context) {
      assertSafeSessionId(providerThreadId);
      const sessionsDir = path.join(context.experimental_paths.dataDir, "sessions");
      fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
      const sessionPath = path.join(sessionsDir, `${providerThreadId}.json`);
      writeFileAtomic(sessionPath, JSON.stringify(session), 0o600);
      return { ok: true as const };
    },

    async deleteSession({ providerThreadId }, context) {
      assertSafeSessionId(providerThreadId);
      const sessionsDir = path.join(context.experimental_paths.dataDir, "sessions");
      let removed = 0;
      for (const suffix of [".json", ".meter.json"]) {
        const target = path.join(sessionsDir, `${providerThreadId}${suffix}`);
        try {
          fs.unlinkSync(target);
          removed += 1;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err;
          }
        }
      }
      return { removed };
    },

    async getHooksStatus(
      { geminiDirs, claudeDirs, codexHomes, piAgentDirs, ompAgentDirs },
      context,
    ) {
      const hookPath = path.join(context.experimental_paths.dataDir, HOOK_FILENAME);
      const hookFileExists = fs.existsSync(hookPath);

      const agyInstalled = uniqueExpandedDirs(geminiDirs).some((dir) =>
        isAgyHookInstalled(path.join(dir, "config", "hooks.json")),
      );
      const claudeInstalled = uniqueExpandedDirs(claudeDirs).some((dir) =>
        isPostToolUseHookInstalled(path.join(dir, "settings.json")),
      );
      const codexInstalled = uniqueExpandedDirs(codexHomes).some((dir) =>
        isPostToolUseHookInstalled(path.join(dir, "hooks.json")),
      );
      const piInstalled = uniqueExpandedDirs(piAgentDirs).some((dir) =>
        isPiOmpExtensionInstalled(dir),
      );
      const ompInstalled = expandOmpAgentDirs(ompAgentDirs).some((dir) =>
        isPiOmpExtensionInstalled(dir),
      );

      return {
        hookPath,
        hookFileExists,
        agyInstalled,
        claudeInstalled,
        codexInstalled,
        piInstalled,
        ompInstalled,
      };
    },
  },
  // Never strip CLI hooks on host worker idle eviction / reload / shutdown.
  async dispose() {},
});
