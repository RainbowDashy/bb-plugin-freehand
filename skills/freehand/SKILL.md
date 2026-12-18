---
name: freehand
description: "Inspect FreeHand context usage, stage or trigger working-memory checkpoints, query the FTS5 recall archive, and reconcile CLI meter hooks."
---

# FreeHand

## Checkpoint decision tree

```text
Is this thread finishing a one-shot task and will not continue?
├── Yes → Skip checkpointing and write your final reply.
└── No
    ├── Has `[meter]` cued a checkpoint, or did you just finish a noisy dead-end or log dump?
    │   ├── No → Keep the warm prompt cache and continue working.
    │   └── Yes → Finish all tool calls for this turn first, then call `freehand_checkpoint`:
    │       ├── More work remains right now → Pass `next_step`, reply with a one-line status update, and call no more tools.
    │       └── Waiting for user input → Omit `next_step`, write your normal reply, and call no more tools.
```

## Writing `brief` and `pinned`

BB appends mechanical ground truth automatically on clear: files edited via file tools, active `local_bash` background commands (with command and log path), trailing actions, archive `#seq` range, and (when `next_step` is omitted) your last reply to the user.

- Spend `brief` on what BB cannot infer: current state, decisions and their reasons, exact paths and symbols you still need, host or `PATH` quirks, dead ends not to retry, and remaining steps. Do not waste space manually re-listing edited files.
- Put durable goals and hard user constraints in `pinned`. Omit `pinned` on later checkpoints unless those invariants changed.
- Never call tools after staging `freehand_checkpoint`. BB clears the live session as soon as the turn goes idle, so post-stage actions miss your `brief`.

## Guards and limits

- **`next_step` floor and hop cap.** Passing `next_step` requires at least 20,000 tokens or 4 tool calls since the last clear so sessions cannot loop on empty resets. Unattended chains pause after `maxAutoCheckpoints` hops and save the planned `next_step` in the footer for user confirmation.
- **Background tasks.** Detached `local_bash` commands (such as dev servers) carry over into the mechanical footer automatically. Live background subagents block checkpointing by default so in-flight work is not lost; wait for them, or pass `force: true` to abort them and checkpoint now.
- **Scope limits.** FreeHand stands down while `blackhole` is enabled. Side chats and small fast models (`haiku`, `flash`, `mini`, `luna`, unless `allowSmallModels` is enabled) receive read-only working memory and `freehand_recall` only. A manual `bb thread clear` drops active working memory while keeping prior checkpoints searchable in `freehand_recall`.

## Searching archived history (`freehand_recall`)

Use `freehand_recall({ query, offset? })` after a reset to inspect pre-checkpoint history verbatim. Ranked searches (`mode:diff <terms>` and free-text FTS5) return archived pre-clear entries ahead of `(current session)` hits.

- `#142` or `#140..150`: read exact event sequence(s).
- `checkpoint` or `checkpoint:2`: list checkpoints or read Checkpoint #2 in full.
- `mode:touched [path]`: list files modified in this thread, optionally filtered by path substring.
- `mode:diff <terms>`: search unified diffs and file-change entries.
- `/regex/`: regular-expression scan across indexed entries.
- Free-text terms: BM25-ranked SQLite FTS5 search.

## CLI reference (`bb freehand`)

- `bb freehand status [thread] [--json]` (alias `bb freehand meter`): show context usage, effective ceiling, cache %, cue threshold, active `CP #`, session tool attachment state, host hook status, and Blackhole state.
- `bb freehand checkpoint [thread] [--recover]`: send a hidden `agent-only` warm checkpoint prompt (starts immediately when idle or queues behind an active turn). Pass `--recover` for immediate mechanical overflow recovery.
- `bb freehand brief [thread] [--reset]`: print active `pinned`, `brief`, and mechanical footer, or drop active working memory with `--reset` without deleting the recall archive.
- `bb freehand recall <query> [--thread <id>] [--offset <n>]`: query the thread archive from the terminal.
- `bb freehand hooks [sync|uninstall]`: reconcile or remove `agy`, `claude-code`, `codex`, `pi`, and `omp` mid-turn meter hooks across connected hosts.
