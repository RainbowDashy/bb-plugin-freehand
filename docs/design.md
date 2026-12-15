# `bb-plugin-freehand` Design Specification

`bb-plugin-freehand` (`id: "freehand"`) brings the three core ideas of [microsoft/FreeHand](https://github.com/microsoft/FreeHand)—**factual mid-turn proprioception**, **model-owned context boundaries**, and **working memory separated from an append-only log**—to BB's orchestration layer while keeping native AI CLIs (`antigravity-plus` / `agy`, `claude-code`, `codex`) untouched as the inner harnesses.

> [!IMPORTANT]
> `bb-plugin-freehand` and `bb-blackhole` are mutually exclusive because both call `threads.clearContext` and inject post-clear memory through `bb.agents.configure()`. At startup and on `bb.sdk.subscribe({ event: "system:changed" })` (filtered on `ev.changes.includes("plugins-changed")`), `bb-plugin-freehand` checks `bb.sdk.plugins.list()`. While `blackhole` is enabled, `bb-plugin-freehand` stands down cleanly (`configure()` returns `{ tools: [], skills: [] }`, lifecycle handlers no-op) and displays a conflict notice in `bb freehand status` and the thread context card.

---

## 1. Design Principles

1. **Pure factual proprioception (Bitter-Lesson faithful):** Native CLI lifecycle hooks (`PreInvocation` on `agy`, `PostToolUse` on `claude-code` and `codex`) append a purely factual ~20-token `[meter]` line at the tail of context—zero threshold lectures, zero workflow prescriptions, and zero prefix-cache invalidation.
2. **Informed cache-vs-reset agency:** Unlike in-place `transcript.json` edits, `threads.clearContext` resets the provider KV cache and reasoning state. `configure()` states this tradeoff plainly in four lines so frontier models checkpoint only when shedding dead context outweighs resetting a warm cached session.
3. **Hybrid working memory (model semantics + exact mechanical ground truth, read-only to humans):**
   - **Model-authored semantics:** Sticky `pinned` invariants (original goal & hard user constraints) + freeform `brief` (findings, decisions, dead ends, current state). Humans steer corrections naturally in chat (or hit **Reset**), never via manual markdown form-editing. Zero regex heuristic summarizers, zero background observer LLMs.
   - **Mechanical ground-truth footer:** Exact touched files (from `fileChange` items and `turn/diff/updated` diffs), post-checkpoint trailing actions, bounded `lastAssistantText` when yielding to the user, and lossless `#seq` / checkpoint archive pointers.
4. **Zero mid-session prompt churn:** `bb.agents.configure()` returns byte-identical instructions throughout a live provider session; active working memory updates *only* across a `threads.clearContext` boundary.

---

## 2. Architecture & Package Layout

```mermaid
flowchart TD
    subgraph Server["BB Server (src/server.ts)"]
        DB[("SQLite data.db\n(thread_state, checkpoints,\nrecall_entries + external-content FTS5)")]
        CFG["bb.agents.configure()\n(4-line contract + Pinned + Brief + Footer)"]
        TOOLS["2 Eager Agent Tools\nfreehand_checkpoint · freehand_recall"]
        ENG["Lifecycle Engine\nmessage.dispatch + thread.idle +\nturn.failed + experimental_thread.settled"]
        CLI["CLI & App RPC\nbb.cli.register('freehand')"]
    end

    subgraph Host["Enrolled Host Worker (src/host.ts)"]
        SESS["<hostDataDir>/sessions/<providerThreadId>.json"]
        HOOK["<hostDataDir>/meter-hook.mjs\n(materialized from bundled template)"]
        AGY["agy 1.5+\n<geminiDir>/config/hooks.json\n('bb-freehand' -> PreInvocation)"]
        CC["claude-code 2.1+\n<claudeDir>/settings.json\n(hooks.PostToolUse)"]
        CX["codex 0.177+\n<codexHome>/hooks.json\n(hooks.PostToolUse)"]
    end

    subgraph App["BB Frontend (src/app.tsx)"]
        PILL["experimental_threadContextItem\n(Banner + Context Card Row)"]
        VIEW["Read-Only Working Memory View\n(Inspect Pinned & Brief · 1-Click Checkpoint · Reset)"]
    end

    ENG <--> DB
    CFG --> DB
    TOOLS <--> DB
    ENG -->|"host RPC"| SESS
    ENG -->|"syncHooks(enabled, dirs)"| HOOK
    HOOK --> SESS
    AGY --> HOOK
    CC --> HOOK
    CX --> HOOK
    PILL <--> CLI
    VIEW <--> CLI
```

### Directory Structure

```text
bb-plugin-freehand/
├── package.json
├── assets/
│   └── freehand.svg          # Monochrome compact SVG glyph (no style/script/doctype)
├── skills/
│   └── freehand/
│       └── SKILL.md          # Slash/CLI reference for /freehand & bb freehand
└── src/
    ├── contract.ts           # Shared server<->app & server<->host Zod RPC contracts
    ├── server.ts             # Backend factory: SQLite, tools, configure, lifecycle, CLI
    ├── recall.ts             # Incremental event indexer + sanitized SQLite FTS5 engine
    ├── footer.ts             # Mechanical footer compiler (touched files, trailing ops, reply)
    ├── meter-hook-source.ts  # Self-contained ESM source string written by host.ts
    ├── host.ts               # Host worker: session JSON sync + idempotent hook reconciliation
    └── app.tsx               # Thread context item + read-only Working Memory inspector
```

### `package.json` Manifest

Preserves the `engines` and shimmed frontend type-only `devDependencies` (`@types/react`, `@types/react-dom`, `@types/node`, `@types/better-sqlite3`, `typescript`, Radix/Sonner types) generated by `bb plugin new freehand` (`bb plugin types`), with the strict `bb` manifest block:

```json
{
  "name": "bb-plugin-freehand",
  "version": "0.1.0",
  "type": "module",
  "bb": {
    "name": "FreeHand",
    "description": "Factual mid-turn context meter, model-authored working-memory checkpoints, and lossless FTS5 recall.",
    "branding": {
      "icon": "./assets/freehand.svg"
    },
    "server": "./src/server.ts",
    "host": "./src/host.ts",
    "app": "./src/app.tsx",
    "skills": ["skills"]
  },
  "dependencies": {
    "zod": "^4.0.0"
  },
  "devDependencies": {
    "@get-bb/plugin-sdk": "0.6.255"
  }
}
```

---

## 3. Layer 1: Passive Mid-Turn Proprioception (`host.ts` + Embedded `meter-hook.mjs`)

### 3.1 Host Artifact Materialization & Reload-Safe Lifecycle

BB bundles `src/host.ts` into a single `plugin-host-artifacts/freehand/<sha256>/host.mjs` file on each enrolled host, evicts idle host workers after 5 minutes (firing host `dispose()` on every idle stop), and stops a generation's host workers *before* running server `bb.onDispose` on reload/shutdown. Therefore:

1. **Self-contained hook binary & explicit `node` path:** `src/host.ts` embeds `METER_HOOK_SOURCE` (`src/meter-hook-source.ts`) and atomically writes `hookPath = ${context.experimental_paths.dataDir}/meter-hook.mjs` (`0o700`) during `syncHooks`. Hook `"command"` strings are written as `${JSON.stringify(process.execPath)} ${JSON.stringify(hookPath)}` so `/bin/sh -c` resolves the exact Node 22 binary running the host daemon even when `/usr/local/node/bin` is absent from non-login `PATH`.
2. **Explicit hook reconciliation (never in host `dispose()` or server `bb.onDispose`):**
   - Server `bb.onDispose` is used strictly to call the unsubscribe disposers returned by `bb.sdk.subscribe(...)`.
   - `hostClient.call("syncHooks", { enabled, geminiDirs, claudeDirs, codexHomes }, { hostId })` runs on:
     - server startup across connected hosts,
     - `bb.sdk.subscribe({ event: "host:changed" })` when `ev.changes.includes("host-connected") && ev.id`,
     - `settings.onChange` when `passiveMeterHooks` toggles (`false` cleanly strips all three hook entries), and
     - `bb freehand hooks uninstall` (explicit CLI cleanup before uninstalling if desired).
3. **Server-resolved profile directories:** Because `bb machine env` overrides live on the BB server (`bb.sdk.system.machineEnvironment()` and project `machineEnvironment`s) rather than in `host.ts` `process.env`, `server.ts` resolves any configured `BB_ANTIGRAVITY_GEMINI_DIR`, `CLAUDE_CONFIG_DIR`, and `CODEX_HOME` paths for the target `hostId` and passes them in `syncHooks` alongside default `~/.gemini`, `~/.claude`, and `~/.codex`.

### 3.2 Root-Only Session Registry (`<hostDataDir>/sessions/<providerThreadId>.json`)

Every BB thread emits `"thread/identity"` (`data.providerThreadId`) for its root session and additional `"thread/identity"` events with `data.parentToolCallId` set for delegated subagents. `server.ts` tracks **only root identities** (`data.parentToolCallId == null`) and syncs `<hostDataDir>/sessions/<providerThreadId>.json`:

```json
{
  "threadId": "thr_abc123",
  "providerId": "antigravity-plus",
  "model": "gemini-4-carbon",
  "modelContextWindow": 1048576,
  "effectiveCeilingTokens": 512000,
  "usedTokens": 163498,
  "cachedInputTokens": 150592,
  "checkpointCount": 1,
  "compactionGen": 0,
  "turnStartedAtMs": 1797312713773,
  "updatedAtMs": 1797312800000,
  "meterStepInterval": 5
}
```

- **`effectiveCeilingTokens`:** Set to `autoCompactAtTokens` when reported (`claude-code`, e.g. `967,000`), `512,000` on `antigravity-plus` (`agy acp` auto-compacts server-side around ~512k despite reporting `1,048,576`), and `modelContextWindow` elsewhere.
- **Native compaction sync:** Whenever BB emits `"thread/compacted"`, `server.ts` updates `usedTokens` and increments `compactionGen` so `meter-hook.mjs` resets its token baseline.
- **Subagent, stale & non-BB fast exit in `meter-hook.mjs`:**
  1. Parses `stdin` JSON. If `input.agent_id || input.parentConversationId` is truthy (subagent call), writes `{}` and exits `0`.
  2. Reads `<hostDataDir>/sessions/${input.session_id ?? input.conversationId}.json`. If missing or `Date.now() - session.updatedAtMs > 24 * 3600_000` (standalone terminal CLI outside BB, side chat, disabled thread, or uninstalled plugin), writes `{}` and exits `0` in `<0.5ms`.

### 3.3 Per-CLI Hook Wiring & Token Extraction

All three CLIs specify `"timeout": 3` (seconds) and fail open (`{}` on any error):

| CLI | Config patch in `syncHooks` | Event & Schema | Mid-turn token calculation in `meter-hook.mjs` | Stdout injection (0% cache bust, 0 BB chat bubbles) |
|---|---|---|---|---|
| **`agy`** (`1.5+`) | `<geminiDir>/config/hooks.json` → top-level `"bb-freehand": { "PreInvocation": [{ "type": "command", "command": "...", "timeout": 3 }] }` | `PreInvocation` (`invocationNum >= 1`) | Scans `stdin.transcriptPath` backward from EOF in `64 KB` chunks (up to `512 KB`) to latest `PLANNER_RESPONSE` (`status === "DONE"`): `base = input_tokens + cache_read_tokens + output_tokens`, plus `Math.round(trailingStepChars / 4)` from trailing `GENERIC` tool-result rows (fallback: `session.usedTokens`). | `{"injectSteps": [{"systemMessage": {"systemMessage": "<meterLine>"}}], "terminationBehavior": ""}` |
| **`claude-code`** (`2.1+`) | `<claudeDir>/settings.json` → `hooks.PostToolUse` entry `{ "matcher": ".*", "hooks": [{ "type": "command", "command": "...", "timeout": 3 }] }` | `PostToolUse` | Scans `stdin.transcript_path` backward in `64 KB` chunks (up to `512 KB`) to latest assistant `message.usage`: `base = input_tokens + cache_read_input_tokens + cache_creation_input_tokens + output_tokens`, plus `Math.round(trailingToolResultChars / 4)`. | `{"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "<meterLine>"}}` |
| **`codex`** (`0.177+`) | `<codexHome>/hooks.json` → `{ "hooks": { "PostToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": "...", "timeout": 3 }] }] } }` | `PostToolUse` | Uses `base = session.usedTokens` (synced from root `thread/tokenUsage/updated`), accumulating `pendingDeltaTokens += Math.ceil(Buffer.byteLength(JSON.stringify(input.tool_response ?? "")) / 4)` while `base === lastBaseTokens` (resetting `pendingDeltaTokens = 0` once `base` advances). Skips emission if `base === 0`. | `{"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "<meterLine>"}}` |

### 3.4 Cadence, Parallel-Batch Coalescing & Factual `[meter]` Format

- **On `agy` (`PreInvocation`):** Fires once per model call (`stdin.invocationNum = 1, 2, ...`). Emits when `invocationNum % meterStepInterval === 0` or `estUsedTokens - lastEmittedTokens >= 20_000`.
- **On `claude-code` & `codex` (`PostToolUse`):** Persists `{ lastBaseTokens, pendingDeltaTokens, lastEmittedTokens, stepCount, stepsSinceEmit, compactionGen }` in `<hostDataDir>/sessions/${sessionId}.meter.json`. Parallel tool calls share the same `base` (`base === lastBaseTokens`), so `stepCount` and `stepsSinceEmit` increment only when `base` advances (coalescing parallel batches deterministically without wall-clock timers), while `estUsedTokens = base + pendingDeltaTokens` still triggers an immediate emit whenever `estUsedTokens - lastEmittedTokens >= 20_000`.
- **Factual 1-line `[meter]` output (~20 tokens, zero prescriptive text):**
  - Standard window: `[meter] step 10 | ctx 73.3k / 258.4k (28%) | cached 94% | CP #1 | 6.4m`
  - With lower auto-compact ceiling (`agy acp`): `[meter] step 10 | ctx 163.5k / 512k auto-compact (1.05M max) | cached 96% | CP #1 | 6.4m`

---

## 4. Layer 2: Hybrid Working Memory (`bb.agents.configure`)

`bb.agents.configure(ctx)` runs synchronously on the BB server whenever a provider session is constructed (`thread.start` and the first turn after `clearContext`).

### 4.1 Scoping, Frontier-Model Gating & Synchronous Fork Inheritance

1. **Stand-down & opt-out:** Returns `{ tools: [], skills: [] }` when `isBlackholeRunning` is true, or when disabled via `ctx.pluginMetadata.enabled === false` / `enabledByDefault === false`.
2. **Synchronous fork inheritance (`ctx.thread.sourceThreadId`):** If `ctx.thread.id` has no row in `thread_state` and `ctx.thread.sourceThreadId` is non-null, `configure(ctx)` synchronously copies the source thread's active `pinned`, `brief`, `mechanical_footer`, and `checkpoints` rows in SQLite before returning—eliminating any race with async `thread.created` delivery.
3. **Side chats (`ctx.origin.kind === "fork" && ctx.origin.pluginId === "side-chat"`):** Returns `tools: ["freehand_recall"]` (omitting `freehand_checkpoint` so side chats can never clear or auto-continue) alongside read-only inherited working memory.
4. **Non-frontier model guard:** Upstream FreeHand benchmarks show self-managed context degrades smaller/fast models. When `allowSmallModels` is `false` (default) and `ctx.provider.model` matches `/\b(haiku|flash|luna|mini)\b/i`, `configure(ctx)` exposes `tools: ["freehand_recall"]` and omits `freehand_checkpoint`.
5. **Frontier main & child threads:** Returns `tools: ["freehand_checkpoint", "freehand_recall"]`, `skills: ["freehand"]`, and the instruction block below.

### 4.2 Composed Instruction Block (`<= 16 KiB`, zero mid-session edits)

Before Checkpoint #1, `configure()` returns only four factual lines (~360 chars):

```markdown
## FreeHand Context & Working Memory
- `[meter]` lines report your current context usage, cache hit share, checkpoint count, and elapsed turn time.
- Calling `freehand_checkpoint` saves your working memory (`pinned` + `brief`), clears the live session (resetting the warm prompt cache), and starts fresh—use it at natural phase boundaries only when shedding dead context is worth a cold session start, then end your turn without further tool calls.
- All pre-checkpoint events, outputs, diffs, and earlier checkpoints remain searchable verbatim via `freehand_recall`.
```

After Checkpoint #K (`K >= 1`), `configure()` appends:

```markdown
### Pinned Goal & Constraints (carries forward automatically; pass `pinned` to revise)
<verbatim model-authored pinned block, <= 2,000 chars>

### Active Working Brief (Checkpoint #2)
<verbatim model-authored brief block, <= 10,000 chars>

### Mechanical Ground Truth (recorded by BB)
- **Touched files (4):** `src/server.ts` (#84, #192), `src/host.ts` (#141), ...
- **Post-checkpoint actions (#208..#211):** Ran `pnpm typecheck` (exit 0).
- **Last reply shown to user (#212):**
  > <bounded lastAssistantText (<= 2,000 chars, included whenever checkpoint yielded back to the user)>
- **Archive:** Events `#1..#213` and prior checkpoints `CP #1..#2` available via `freehand_recall`.
```

---

## 5. Layer 3: Minimal Eager Agent Tool Surface

Both tools declare `experimental_alwaysListed: true` and keep their combined JSON schema under `800 bytes` within `agy`'s 16 KB eager MCP budget.

### 5.1 `freehand_checkpoint`

```ts
parameters: z.object({
  brief: z
    .string()
    .min(1)
    .max(10_000)
    .describe(
      "Markdown working memory for the next session: current state, key findings/decisions, exact paths/symbols, and dead ends to avoid.",
    ),
  pinned: z
    .string()
    .max(2_000)
    .optional()
    .describe(
      "Durable goal & hard user constraints. Carries forward automatically if omitted; pass to initialize or update.",
    ),
  next_step: z
    .string()
    .max(2_000)
    .optional()
    .describe(
      "Concrete prompt to auto-start in the fresh session. Omit to clear context and wait for the user.",
    ),
})
```

**Validation & Guards:**
1. **Background tasks check:** Calls `bb.sdk.threads.experimental_backgroundTasks.list({ threadId })`. Refuses (`isError: true`) if any background command or subagent is active.
2. **Minimum-work floor (when `next_step` is set):** Requires `>= 20,000` tokens or `>= 4` tool calls accrued since the last `"thread/context/cleared"` event; otherwise refuses auto-continue so an agent cannot enter an empty reset loop.
3. **Unattended hop cap:** Tracks `auto_continue_chain` (reset to `0` on every human message). When `auto_continue_chain >= settings.maxAutoCheckpoints` (`3`), stages `pinned` + `brief` with `staged_next_step = null` (folding `Planned next_step` into the footer) and instructs the agent to summarize status and yield to the user.
4. **Staging:** Persists `pending_checkpoint = 1`, `staged_at_seq`, `staged_pinned`, `staged_brief`, and `staged_next_step` in SQLite and returns:
   `"Checkpoint #K staged. Finish this turn now with a short status line and make no further tool calls."`

### 5.2 `freehand_recall`

```ts
parameters: z.object({
  query: z
    .string()
    .min(1)
    .max(500)
    .describe(
      'Query: "#142" or "#140..150" (exact events), "checkpoint" or "checkpoint:1", "mode:touched [path]", "mode:diff <terms>", "/regex/", or FTS5 search terms.',
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Character offset when paging a large single entry (#seq) or result offset."),
})
```

- Syncs unindexed events via `bb.sdk.threads.events.list({ threadId, afterSeq, limit: 100 })`.
- **Mandatory FTS5 `MATCH` sanitization:** Free-text queries split on whitespace and wrap every token in escaped double quotes (`query.trim().split(/\s+/).filter(Boolean).map(t => '"' + t.replace(/"/g, '""') + '"').join(" ")`) so hyphens (`bb-freehand`), file paths (`src/server.ts`), colons, `+`, and quotes never trigger `SqliteError` FTS5 syntax errors.
- Caps output at `<= 6,000` characters per call with explicit `offset` continuation hints, and appends a `[meter]` footer *only* when `passiveMeterHooks` is `false`.

---

## 6. Layer 4: Race-Free Checkpoint, Resume & Overflow Recovery Engine

```mermaid
sequenceDiagram
    participant A as Native CLI Agent
    participant S as server.ts (per-thread mutex)
    participant BB as BB Core
    participant U as User

    A->>S: freehand_checkpoint({ brief, pinned?, next_step? })
    S->>S: Stage pending_checkpoint = 1 (staged_at_seq)
    S-->>A: "Checkpoint staged. Finish turn now."
    opt Queued submission while turn winds down
        U->>BB: Submit message
        BB->>S: hook: message.dispatch
        S-->>BB: { action: "wait", reason: "Applying FreeHand checkpoint…" }
    end
    A->>BB: Turn ends
    BB->>S: event: thread.idle ({ thread, lastAssistantText })
    S->>BB: events.list(afterSeq: staged_at_seq) & backgroundTasks.list()
    alt Post-stage user steer (turn/input/accepted), user Stop (system/thread/interrupted), OR active bg task
        S->>S: Abort staged clear (pending_checkpoint = 0)
        S->>BB: recheck("message.dispatch")
    else Safe to apply checkpoint
        S->>BB: threads.clearContext({ threadId })
        S->>BB: Read newest "thread/context/cleared" seq -> applied_at_clear_seq
        S->>S: Commit CP #K + footer (touched files, trailing ops, lastAssistantText)
        S->>BB: threads.queuedMessages.list({ threadId })
        alt User queued message exists
            S->>S: Fold planned next_step into footer; pending_checkpoint = 0
            S->>BB: recheck("message.dispatch")
        else Queue empty & staged_next_step present
            S->>S: Increment auto_continue_chain; pending_checkpoint = 0
            S->>BB: recheck("message.dispatch")
            S->>BB: threads.send({ threadId, mode: "start", input: [{ type: "text", text: next_step, mentions: [] }] })
        else Queue empty & no staged_next_step
            S->>S: pending_checkpoint = 0
            S->>BB: recheck("message.dispatch")
        end
    end
```

### Key Lifecycle Guarantees

1. **User `"Send now"` steer & `Stop` safety:** Inside `thread.idle` (under a per-thread mutex), `server.ts` resets `overflow_recovered_since_idle = 0` and inspects events after `staged_at_seq`: if any `"turn/input/accepted"` (user clicked **Send now** bypassing `message.dispatch`), any `"system/thread/interrupted"` (user clicked **Stop** / `bb thread stop`), or any active `experimental_backgroundTasks.list` entry exists, `server.ts` cancels the staged clear (`pending_checkpoint = 0`) and calls `recheck("message.dispatch")`.
2. **Non-idle terminal settlement (`bb.events.on("experimental_thread.settled")`):** On `outcome: "failed" | "cancelled" | "archived" | "deleted"`, clears `pending_checkpoint = 0` and calls `recheck("message.dispatch")` so a failed or interrupted turn after `freehand_checkpoint` can never deadlock the thread's dispatch queue.
3. **TOCTOU-proof continuation (`mode: "start"`):** `threads.send` uses `mode: "start"` (never `"auto"` or `"steer"`): if a user turn raced in between `recheck("message.dispatch")` and `threads.send`, BB rejects `mode: "start"` cleanly rather than steering `next_step` into the user's turn.
4. **Exact manual-clear detection (`"thread/context/cleared"`):** Right after `clearContext` resolves, `server.ts` records the resulting `"thread/context/cleared"` event's `seq` in `applied_at_clear_seq`. Whenever a `"thread/context/cleared"` event with `seq > applied_at_clear_seq` is observed (a manual `bb thread clear`), `server.ts` sets `active_memory = 0` (`pinned = null, brief = null`) while retaining prior checkpoints in `freehand_recall`.
5. **Loop-safe single-attempt overflow recovery (`bb.events.on("turn.failed")`):**
   - Triggers only when `event.errorInfo?.category === "context-window-exceeded"`, `event.originPluginId !== bb.pluginId`, `isBlackholeRunning === false`, and `thread_state.overflow_recovered_since_idle === 0` (preventing an infinite `clearContext` → `threads.send` loop when an oversized prompt attachment overflows even a blank session, because `threads.send` mints a fresh `requestId` with `attemptNumber === 1`).
   - Under the per-thread mutex: sets `overflow_recovered_since_idle = 1` (reset only on `thread.idle` or a new human prompt in `message.dispatch`), compiles a purely mechanical recovery checkpoint (`trigger_kind: "overflow_recovery"`), and calls `bb.sdk.threads.clearContext({ threadId })`.
   - If `threads.queuedMessages.list({ threadId })` is non-empty, calls `recheck("message.dispatch")` so the newer queued message leads; otherwise looks up the failed request in `threads.events.list({ threadId, order: "desc", types: ["client/turn/requested"], limit: 20 })` matching `e.data.requestId === event.requestId` and re-dispatches `e.data.input` (preserving `e.data.execution` overrides) once with `mode: "start"`.
6. **Non-blocking deletion cleanup (`bb.events.on("thread.deleted")`):** Deletes SQLite rows for `thread.id` (`AFTER DELETE` triggers clean `recall_fts`) and fires an async host unlink of `<hostDataDir>/sessions/${providerThreadId}*` (backed by a 7-day TTL sweep during `syncHooks` for hosts offline at delete time).

---

## 7. Layer 5: SQLite Schema & External-Content FTS5 Index

BB's `better-sqlite3` compiles SQLite with `ENABLE_FTS5` and `SQLITE_DQS=0` (single-quoted SQL string literals only). Using an **external-content** FTS5 table avoids duplicating `recall_entries` payloads on disk and keeps `DELETE` indexed by `rowid`:

```sql
CREATE TABLE IF NOT EXISTS thread_state (
  thread_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  host_id TEXT,
  provider_id TEXT,
  root_provider_thread_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  active_memory INTEGER NOT NULL DEFAULT 0,
  pinned TEXT,
  brief TEXT,
  mechanical_footer TEXT,
  checkpoint_count INTEGER NOT NULL DEFAULT 0,
  applied_at_clear_seq INTEGER NOT NULL DEFAULT 0,
  auto_continue_chain INTEGER NOT NULL DEFAULT 0,
  overflow_recovered_since_idle INTEGER NOT NULL DEFAULT 0,
  pending_checkpoint INTEGER NOT NULL DEFAULT 0,
  staged_pinned TEXT,
  staged_brief TEXT,
  staged_next_step TEXT,
  staged_at_seq INTEGER,
  last_indexed_seq INTEGER NOT NULL DEFAULT 0,
  last_used_tokens INTEGER NOT NULL DEFAULT 0,
  last_cached_tokens INTEGER NOT NULL DEFAULT 0,
  context_window_tokens INTEGER,
  auto_compact_tokens INTEGER,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS checkpoints (
  thread_id TEXT NOT NULL,
  cp_number INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  staged_at_seq INTEGER NOT NULL,
  clear_seq INTEGER NOT NULL,
  tokens_before INTEGER,
  pinned TEXT,
  brief TEXT NOT NULL,
  mechanical_footer TEXT NOT NULL,
  next_step TEXT,
  trigger_kind TEXT NOT NULL, -- 'agent' | 'user_warm' | 'overflow_recovery'
  PRIMARY KEY (thread_id, cp_number)
);

CREATE TABLE IF NOT EXISTS recall_entries (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,         -- 'user' | 'assistant' | 'tool' | 'diff' | 'system'
  tool_name TEXT,
  touched_paths TEXT,         -- JSON array normalized via experimental_getRelativeHostPath
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  UNIQUE (thread_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_recall_thread_kind ON recall_entries(thread_id, kind, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS recall_fts USING fts5(
  title,
  body,
  touched_paths,
  content = 'recall_entries',
  content_rowid = 'rowid',
  tokenize = 'unicode61'
);

CREATE TRIGGER IF NOT EXISTS recall_entries_ai AFTER INSERT ON recall_entries BEGIN
  INSERT INTO recall_fts(rowid, title, body, touched_paths)
  VALUES (new.rowid, new.title, new.body, new.touched_paths);
END;

CREATE TRIGGER IF NOT EXISTS recall_entries_ad AFTER DELETE ON recall_entries BEGIN
  INSERT INTO recall_fts(recall_fts, rowid, title, body, touched_paths)
  VALUES ('delete', old.rowid, old.title, old.body, old.touched_paths);
END;
```

- **FTS5 Search Query:**
  ```sql
  SELECT e.seq, e.kind, e.tool_name, e.title, e.body, bm25(recall_fts) AS rank
  FROM recall_fts
  JOIN recall_entries e ON e.rowid = recall_fts.rowid
  WHERE recall_fts MATCH ? AND e.thread_id = ?
  ORDER BY rank
  LIMIT 25;
  ```
- **Cross-OS Touched-File Extraction (`footer.ts` & `recall.ts`):**
  Extracts modified paths from both `item/completed` `fileChange.changes[].path` and `turn/diff/updated` unified diff headers (`+++ b/...`). Normalizes paths via `experimental_getRelativeHostPath({ rootPath: envPath, candidatePath })` from `@get-bb/plugin-sdk`, falling back to `candidatePath` when `null` (e.g. edits in an `additionalPaths` sibling checkout).

---

## 8. Layer 6: Read-Only UI Inspector & CLI

### 8.1 BB Frontend (`src/app.tsx`)

Registers `app.slots.experimental_threadContextItem` (`id: "working-memory"`, `title: "FreeHand"`, `group: experimental_THREAD_INFO_ROW_GROUPS.environment`):

- **Banner & Context Card Row:**
  - When `isBlackholeRunning`: `FreeHand · Paused (disable Blackhole)`
  - Active thread: `FreeHand · CP #2 · 164k / 512k · 96% cached` (with an inline **`Checkpoint`** button when `idle`, or **`Recover`** if failed on context overflow).
- **Read-Only Working Memory Popover / View (on click):**
  - Displays the active `Pinned` invariants, `Brief`, mechanical footer, and collapsible `CP #1..#K` history (`tokens_before` deltas).
  - Three zero-ceremony controls: **Checkpoint Now** (sends a 1-turn warm-cache checkpoint prompt with `mode: "start"`), **Forget Working Memory** (resets `active_memory = 0`), and a per-thread **Enabled** switch (`pluginMetadata.enabled`).

### 8.2 CLI Surface (`bb.cli.register(defineCli(...))`)

| Command | Behavior |
|---|---|
| `bb freehand status [thread]` *(alias `meter`)* | Shows context usage, effective ceiling, cache %, active `CP #`, host hook status, and `blackhole` coexistence state (`--json` supported). |
| `bb freehand checkpoint [thread] [--recover]` | Triggers a warm-agent checkpoint on an `idle` thread, or immediate mechanical overflow recovery with `--recover`. |
| `bb freehand brief [thread] [--reset]` | Prints the active `pinned` + `brief` + mechanical footer, or drops it with `--reset`. |
| `bb freehand recall <query> [--thread <id>] [--offset <n>]` | Queries the thread's FTS5 / `#seq` / `checkpoint:K` recall archive. |
| `bb freehand hooks [sync\|uninstall]` | Explicitly reconciles or removes CLI hooks across connected hosts. |

### 8.3 Plugin Settings (`bb.settings.define`)

| Key | Type | Default | Purpose |
|---|---|---|---|
| `enabledByDefault` | `boolean` | `true` | Enable `bb-plugin-freehand` on non-side-chat threads unless overridden per thread. |
| `passiveMeterHooks` | `boolean` | `true` | Maintain `agy`, `claude-code`, and `codex` mid-turn `[meter]` hooks on enrolled hosts. |
| `meterStepInterval` | `number` | `5` | Emit `[meter]` every N model steps (`1..50`; `1` = every step). |
| `maxAutoCheckpoints` | `number` | `3` | Max unattended `next_step` checkpoint hops before pausing `idle` for user confirmation (`0..10`). |
| `allowSmallModels` | `boolean` | `false` | Expose `freehand_checkpoint` to non-frontier fast tiers (`haiku`, `flash`, `mini`, `luna`). |

---

## 9. Implementation & Verification Plan

1. **Milestone 1 — Scaffold, External-Content FTS5 Store & Footer Compiler (`contract.ts`, `recall.ts`, `footer.ts`):**
   - Scaffold `bb-plugin-freehand` via `bb plugin new freehand` (`bb plugin types`) and verify `bb plugin build`.
   - Implement external-content `recall_fts` with `AFTER INSERT`/`AFTER DELETE` triggers, mandatory double-quote FTS5 token sanitization, `#seq` / `checkpoint:K` / `mode:touched` / `mode:diff` / `/regex/` queries, `6,000`-char pagination, and `experimental_getRelativeHostPath` (`null`-safe) touched-file extraction.
2. **Milestone 2 — Orchestration & Race-Free Lifecycle Engine (`server.ts`):**
   - Implement `bb.agents.configure()` (synchronous `sourceThreadId` fork copy, side-chat & small-model gating, `plugins-changed` `blackhole` stand-down), `freehand_checkpoint`, `freehand_recall`, `message.dispatch` wait-lock, `thread.idle` mutex (`turn/input/accepted` steer abort, `system/thread/interrupted` Stop abort, background-task re-check, `"thread/context/cleared"` tracking, `mode: "start"` continuation), `experimental_thread.settled` queue-deadlock cleanup, and `turn.failed` (`overflow_recovered_since_idle` + `client/turn/requested` lookup) recovery.
3. **Milestone 3 — Enrolled Host Worker & Bundled `meter-hook.mjs` (`meter-hook-source.ts`, `host.ts`):**
   - Implement root-only `<hostDataDir>/sessions/<providerThreadId>.json` sync, `process.execPath` hook invocation, `64 KB`-chunk backward transcript scanning, Codex `pendingDeltaTokens` burst accumulation, subagent & 24h staleness fast-exit, `bb.sdk.system.machineEnvironment()` profile dir resolution, and reload-safe `syncHooks` (never uninstalling in `onDispose` / host `dispose`).
4. **Milestone 4 — Read-Only UI Inspector, CLI & Live Multi-CLI Verification (`app.tsx`, `skills/freehand/SKILL.md`):**
   - Implement `bb freehand` CLI commands and `experimental_threadContextItem` (`title: "FreeHand"`, read-only inspector + 1-click **Checkpoint** / **Forget**).
   - Verify clean stand-down alongside active `blackhole`, then disable `blackhole` and verify end-to-end across live `antigravity-plus`, `claude-code`, and `codex` threads.
