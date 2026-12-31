# bb-plugin-freehand

Context management for [BB](https://getbb.app) threads running Antigravity (`agy`), Claude Code, Codex, Pi, and OMP (`acp-omp`), inspired by [microsoft/FreeHand](https://github.com/microsoft/FreeHand).

Most coding agents run blind until their context window hits 80 to 95 percent full. Then the CLI triggers automatic compaction, often right in the middle of a refactor, and replaces the conversation with a generic summary that drops details you cared about.

FreeHand borrows two ideas from Microsoft's FreeHand paper and adapts them to BB: show the model how full its context is while it works, and let the model choose when to reset at a clean phase boundary using working memory it wrote itself. Everything from before the reset stays searchable in BB.

## Install

If you use `bb-plugin-blackhole`, disable it first so the two plugins do not fight over `clearContext`:

```bash
bb plugin disable blackhole
bb plugin install git:https://github.com/RainbowDashy/bb-plugin-freehand.git@main
```

## How it works

### Live context meter

Every 5 model steps (or right after a tool dumps 20k+ tokens of output), a local hook appends a one-line status note to the end of the model's context:

```text
[meter] step 10 | ctx 163.5k / 512k auto-compact (32%, 1.05M max) | cached 96% | CP #1 | 6.4m
```

When a CLI auto-compacts below the model's full window, the meter shows that ceiling and percentage directly: `autoCompactAtTokens` from BB on Claude Code, the 512k server ceiling on Antigravity, live `getContextBreakdown().thresholdTokens` on OMP, `settings.json` `compaction.reserveTokens` on Pi, and `model_auto_compact_token_limit` from `config.toml` on Codex when set. Once usage crosses your configured `checkpointThreshold` (default `400k`, or a percentage like `65%`) on checkpoint-capable threads, `[meter]` appends a short cue reminding the agent to checkpoint at the next clean boundary.

Appending at the tail keeps the prompt prefix cache intact, adds no chat bubbles to your BB timeline, and does nothing when you run `agy`, `claude`, `codex`, `pi`, or `omp` in a terminal outside BB.

### Model-written checkpoints (`freehand_checkpoint`)

When an agent finishes a noisy phase like log digging or debugging, it can call `freehand_checkpoint` to drop stale context and stay ahead of CLI auto-compaction. Working memory has three parts:

- **`pinned`** carries your original goal and hard constraints forward automatically across checkpoints so early rules do not fade after two or three resets.
- **`brief`** holds current state, key decisions, exact file paths, and dead ends to avoid.
- **Mechanical ground truth** is appended by BB automatically: every touched file, carried-over background commands (such as dev servers), any tool calls made after staging the checkpoint, the last reply shown to you (so "do option 2" still makes sense on the next turn), and archive sequence numbers.

Once the turn goes idle, BB clears the live provider session and loads that working memory into the fresh one. If the agent passed a `next_step` prompt and you have not queued a message of your own, BB starts the next phase automatically, up to 3 unattended hops before pausing to check in with you.

If a turn ever fails with `context-window-exceeded`, FreeHand builds a mechanical recovery checkpoint, clears the session, and replays your prompt once so the thread does not get stuck.

### Lossless archive (`freehand_recall`)

Clearing the provider session does not throw history away. FreeHand indexes every message, command output, diff, and earlier checkpoint for the thread. In the fresh session, the agent can look up exact event numbers (`#142`, `#140..150`), modified files (`mode:touched`), diffs (`mode:diff`), past checkpoints (`checkpoint:1`), regexes (`/pattern/`), or search terms.

## Using it

Most of the time you do not need to touch anything. FreeHand turns on by default for frontier-model threads (including forks and Side Chats), while small fast models (Haiku, Flash, Mini, Luna) stay read-only (`freehand_recall` only) unless `allowSmallModels` is enabled. Just steer and correct the agent in chat as usual.

- **FreeHand pill in BB.** Sitting above the composer (or in the Thread Context Card on wide panes), it shows live context size, cache hit share, and checkpoint count.
- **Checkpoint button.** Click **Checkpoint** (or **Queue checkpoint** in the inspector during an active turn) when context gets heavy. BB sends a hidden `agent-only` prompt with no user bubble in chat, asking the warm agent to write its own `pinned` and `brief` before resetting. If a turn is already running, the request waits in the queue until that turn finishes.
- **Working memory inspector.** Click the FreeHand row to read `Pinned`, `Brief`, `Mechanical Ground Truth`, and past `CP #1..#K` checkpoints, forget active memory, or turn FreeHand off for that thread.
- **Starting fresh.** BB's normal **Clear context** (`bb thread clear`) also drops FreeHand's active working memory so a manual clear starts from a blank slate.

## CLI

```bash
bb freehand status              # (or `bb freehand meter`) tokens, ceiling, cache %, CP #, and host hooks
bb freehand checkpoint          # send or queue a hidden agent-only warm checkpoint (`--recover` if overflowed)
bb freehand brief               # print active Pinned + Brief (`--reset` to forget it)
bb freehand recall "auth token" # search the thread's full history (`#seq`, `mode:touched`, `checkpoint:1`, etc.)
bb freehand hooks sync          # reconcile or `uninstall` CLI meter hooks across connected hosts
```

## Settings

Configure in `Settings -> Installed plugins -> FreeHand Memory` or with `bb plugin config freehand-memory set <key> <value>`:

| Setting | Default | What it controls |
| --- | --- | --- |
| `enabledByDefault` | `true` | Enable FreeHand on new threads unless turned off per thread. |
| `passiveMeterHooks` | `true` | Keep `agy`, `claude-code`, `codex`, `pi`, and `omp` meter hooks/extensions installed on connected hosts. |
| `meterStepInterval` | `5` | Steps between `[meter]` updates (`1` to `50`; `1` emits every step). |
| `checkpointThreshold` | `"400k"` | When to cue `freehand_checkpoint`: a token target (`"400k"`, auto-clamped on smaller windows), a percentage of the auto-compact ceiling (`"65%"`, 10%–95%), or `"off"`. |
| `maxAutoCheckpoints` | `3` | Unattended `next_step` checkpoint hops allowed before pausing for you. |
| `allowSmallModels` | `false` | Also expose `freehand_checkpoint` to smaller fast models (`haiku`, `flash`, `mini`, `luna`). |

## Development

See [docs/design.md](docs/design.md) for the full architecture, hook contracts, and state machine spec.

```bash
npm run typecheck
npm test
npm run build
```
