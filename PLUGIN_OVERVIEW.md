Long coding threads lose details when a CLI auto-compacts mid-edit. FreeHand Memory shows the agent its live token usage and auto-compact ceiling mid-turn, lets it checkpoint working memory at clean phase boundaries, and keeps pre-reset history searchable.

## What you get

- **Live mid-turn `[meter]` updates.** Appended every 5 model steps (or after a 20k+ token spike, or on crossing your `checkpointThreshold` — default `65%`, or a token target like `400k`) across Antigravity (`antigravity-plus`), Claude Code (`claude-code`), Codex (`codex`), Pi (`pi`), and OMP (`acp-omp`). Shows the percentage toward each CLI's auto-compact ceiling without breaking the prompt cache or adding chat bubbles, and cues checkpointing once context gets high.
- **Model-authored checkpoints (`freehand_checkpoint`).** Saves sticky `pinned` goals and constraints, an active `brief` (current state, paths, dead ends), and BB-recorded mechanical ground truth (touched files, carried-over background commands, post-stage actions, and last visible reply).
- **Lossless thread archive (`freehand_recall`).** Backed by local SQLite FTS5 so fresh sessions can read exact event ranges (`#140..150`), modified files (`mode:touched`), diffs (`mode:diff`), prior checkpoints (`checkpoint:1`), regexes, or search terms verbatim.
- **Thread context pill and inspector.** Shows live context size, cache hit share, and `CP #1..#K` history above the composer. Lets you trigger or queue a hidden `agent-only` checkpoint (with no user bubble in chat) or run **Recover** after a `context-window-exceeded` error.
- **`bb freehand` CLI.** Run `status`, `checkpoint`, `brief`, `recall`, or `hooks` to inspect or manage working memory and host hooks from the terminal.

## Requirements

- Runs locally inside BB with no external service, API key, or paid account.
- Passive mid-turn `[meter]` hooks run on macOS and Linux hosts and leave standalone terminal CLI sessions outside BB untouched.
- Mutually exclusive with `blackhole`: disable `blackhole` so only one plugin manages thread context resets.
