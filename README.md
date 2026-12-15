# `bb-plugin-freehand`

Factual mid-turn context meter, model-authored working-memory checkpoints, and lossless SQLite FTS5 recall for [BB](https://getbb.app)—inspired by [microsoft/FreeHand](https://github.com/microsoft/FreeHand), built for native AI CLIs (`antigravity-plus` / `agy`, `claude-code`, `codex`).

> **Note:** Mutually exclusive with `bb-plugin-blackhole` (`bb plugin disable blackhole` before activating).

## Install

```bash
bb plugin install git:https://github.com/RainbowDashy/bb-plugin-freehand.git@main
```

See [`docs/design.md`](docs/design.md) for the complete architecture and lifecycle specification.

## Commands

```bash
npm run typecheck
npm test
npm run build
```

## CLI Surface

- `bb freehand status [thread] [--json]` (alias `bb freehand meter`)
- `bb freehand checkpoint [thread] [--recover]`
- `bb freehand brief [thread] [--reset]`
- `bb freehand recall <query> [--thread <id>] [--offset <n>]`
- `bb freehand hooks [sync|uninstall]`
