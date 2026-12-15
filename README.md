# `bb-plugin-freehand`

Factual mid-turn context meter, model-authored working-memory checkpoints, and lossless SQLite FTS5 recall for [BB](https://getbb.app).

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
