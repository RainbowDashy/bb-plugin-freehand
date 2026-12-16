Long coding threads lose critical details when a provider hits its context ceiling and compacts in the middle of an edit. FreeHand Memory gives coding agents mid-turn visibility into their own token budget and lets them reset at natural phase boundaries with structured working memory while keeping every earlier event searchable.

## What you get

- **Live mid-turn `[meter]` updates** injected every 5 model steps (or after a 20k+ token output spike) across Antigravity (`antigravity-plus`), Claude Code (`claude-code`), Codex (`codex`), Pi (`pi`), and OMP (`acp-omp`), without invalidating the prompt prefix cache or adding chat noise.
- **Model-authored checkpoints (`freehand_checkpoint`)** combining sticky `pinned` goals and constraints, an active `brief` (current state, key paths, dead ends), and BB-recorded mechanical ground truth (touched files, post-stage actions, and last visible reply).
- **Lossless thread archive (`freehand_recall`)** backed by local SQLite FTS5 so fresh sessions can read exact sequence ranges (`#140..150`), modified files (`mode:touched`), diffs (`mode:diff`), prior checkpoints (`checkpoint:1`), regexes, or search terms verbatim.
- **Thread context pill and Working Memory inspector** above the composer for viewing live token usage, cache hit share, and `CP #1..#K` history, triggering or queueing a hidden `agent-only` warm checkpoint (with no fake user bubble in chat, queuing cleanly behind an active turn if busy), or running **Recover** after a `context-window-exceeded` error.
- **`bb freehand` CLI** (`status`, `checkpoint`, `brief`, `recall`, `hooks`) for inspecting or managing working memory and host hooks from the terminal.

## Requirements

- Runs locally inside BB with no external service, API key, or paid account.
- Passive mid-turn `[meter]` hooks run on macOS and Linux hosts and leave standalone terminal CLI sessions outside BB untouched.
- Mutually exclusive with `blackhole`: disable `blackhole` so only one plugin manages thread context resets.
