---
name: freehand
description: "Inspect FreeHand context usage, stage or trigger working-memory checkpoints, query the FTS5 recall archive, and reconcile CLI meter hooks."
---

# FreeHand

FreeHand gives threads live mid-turn token, auto-compact ceiling, and cache usage (`[meter]`), explicit context boundaries (`freehand_checkpoint`), and lossless FTS5 recall across cleared sessions (`freehand_recall`).

## Agent tools

- `freehand_checkpoint({ brief, pinned?, next_step?, force? })`: Stage working memory to carry into a fresh session. Pass `next_step` to auto-start the next phase (reply with a short status line; requires at least 20,000 tokens or 4 tool calls since the last clear, capped at `maxAutoCheckpoints` unattended hops), or omit `next_step` to wait for the user (reply normally with your full answer to the user). Either way, make no further tool calls after staging; BB clears the live session once the turn goes idle. Active background commands (`local_bash`, e.g. dev servers) carry over into the mechanical footer automatically; live background subagents refuse by default unless `force: true` is passed to abort them.
- `freehand_recall({ query, offset? })`: Search or inspect pre-checkpoint history verbatim.
  - `#142` or `#140..150`: read exact event sequence(s).
  - `checkpoint` or `checkpoint:2`: list checkpoints or read Checkpoint #2 in full.
  - `mode:touched [path]`: list files modified in this thread (optionally filtered by path substring).
  - `mode:diff <terms>`: search unified diffs and file-change entries.
  - `/regex/`: regular-expression scan across indexed entries.
  - Free-text terms: BM25-ranked SQLite FTS5 search.

## CLI commands (`bb freehand`)

- `bb freehand status [thread] [--json]` (alias `bb freehand meter`): Show context usage, effective ceiling, cache %, active `CP #`, session tool attachment state, connected host hook status, and Blackhole coexistence state.
- `bb freehand checkpoint [thread] [--recover]`: Send a hidden `agent-only` warm checkpoint prompt with no user bubble in chat. Starts immediately when `idle` or queues behind an active turn. Pass `--recover` for immediate mechanical overflow recovery.
- `bb freehand brief [thread] [--reset]`: Print the active `pinned` + `brief` + mechanical footer, or drop active working memory with `--reset` (preserving the recall archive).
- `bb freehand recall <query> [--thread <id>] [--offset <n>]`: Query the thread's recall archive from the terminal.
- `bb freehand hooks [sync|uninstall]`: Reconcile or remove `agy`, `claude-code`, `codex`, `pi`, and `omp` mid-turn meter hooks across connected hosts.

## Operating notes

- **Mutual exclusion with `blackhole`.** FreeHand stands down whenever `blackhole` is enabled. Disable `blackhole` to activate FreeHand.
- **Manual clear (`bb thread clear`).** Drops active working memory while retaining prior checkpoints and history in `freehand_recall`.
- **Small models and side chats.** Side chats and small/fast models (`haiku`, `flash`, `mini`, `luna`, unless `allowSmallModels` is enabled) receive read-only working memory and `freehand_recall` only.
