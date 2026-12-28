import {
  experimental_getRelativeHostPath,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";

export type ThreadEventRow = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>
>[number];

export const RECALL_MAX_CHARS = 6_000;

// SQLite in BB runs with SQLITE_DQS=0, so every SQL string literal uses single quotes.
export const FREEHAND_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS thread_state (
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
    warm_checkpoint_requested INTEGER NOT NULL DEFAULT 0,
    pending_checkpoint INTEGER NOT NULL DEFAULT 0,
    staged_pinned TEXT,
    staged_brief TEXT,
    staged_next_step TEXT,
    staged_paused_next_step TEXT,
    staged_at_seq INTEGER,
    last_indexed_seq INTEGER NOT NULL DEFAULT 0,
    last_used_tokens INTEGER NOT NULL DEFAULT 0,
    last_cached_tokens INTEGER NOT NULL DEFAULT 0,
    context_window_tokens INTEGER,
    auto_compact_tokens INTEGER,
    compaction_gen INTEGER NOT NULL DEFAULT 0,
    turn_started_at_ms INTEGER NOT NULL DEFAULT 0,
    last_model TEXT,
    last_error_category TEXT,
    tool_calls_since_clear INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS checkpoints (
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
    trigger_kind TEXT NOT NULL,
    PRIMARY KEY (thread_id, cp_number)
  )`,
  `CREATE TABLE IF NOT EXISTS recall_entries (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL,
    kind TEXT NOT NULL,
    tool_name TEXT,
    touched_paths TEXT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    UNIQUE (thread_id, seq)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_recall_thread_kind ON recall_entries(thread_id, kind, seq)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS recall_fts USING fts5(
    title,
    body,
    touched_paths,
    content = 'recall_entries',
    content_rowid = 'rowid',
    tokenize = 'unicode61'
  )`,
  `CREATE TRIGGER IF NOT EXISTS recall_entries_ai AFTER INSERT ON recall_entries BEGIN
    INSERT INTO recall_fts(rowid, title, body, touched_paths)
    VALUES (new.rowid, new.title, new.body, new.touched_paths);
  END`,
  `CREATE TRIGGER IF NOT EXISTS recall_entries_ad AFTER DELETE ON recall_entries BEGIN
    INSERT INTO recall_fts(recall_fts, rowid, title, body, touched_paths)
    VALUES ('delete', old.rowid, old.title, old.body, old.touched_paths);
  END`,
  `CREATE TABLE IF NOT EXISTS host_profile_dirs (
    host_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    dir_path TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (host_id, kind, dir_path)
  )`,
  `ALTER TABLE thread_state ADD COLUMN staged_force INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE thread_state ADD COLUMN last_session_boundary_seq INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE thread_state ADD COLUMN bg_backfilled INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE thread_state ADD COLUMN last_checkpoint_error TEXT`,
  `ALTER TABLE thread_state ADD COLUMN draft_pinned TEXT`,
  `ALTER TABLE thread_state ADD COLUMN draft_brief TEXT`,
  `ALTER TABLE thread_state ADD COLUMN draft_at_seq INTEGER`,
  `CREATE TABLE IF NOT EXISTS bg_tasks (
    thread_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    opened_seq INTEGER NOT NULL,
    task_type TEXT NOT NULL,
    description TEXT NOT NULL,
    parent_tool_call_id TEXT,
    command TEXT,
    output_file TEXT,
    settled INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (thread_id, item_id)
  )`,
  `ALTER TABLE thread_state ADD COLUMN has_context_window_usage INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE thread_state ADD COLUMN configured_tools INTEGER NOT NULL DEFAULT -1`,
  `ALTER TABLE thread_state ADD COLUMN source_thread_id TEXT`,
];

export type RecallEntryKind = "user" | "assistant" | "tool" | "diff" | "system";

export interface RecallEntryInput {
  threadId: string;
  seq: number;
  createdAtMs: number;
  kind: RecallEntryKind;
  toolName: string | null;
  touchedPaths: string[];
  title: string;
  body: string;
}

export interface RecallEntryRow {
  rowid: number;
  thread_id: string;
  seq: number;
  created_at_ms: number;
  kind: RecallEntryKind;
  tool_name: string | null;
  touched_paths: string | null;
  title: string;
  body: string;
}

export interface CheckpointRow {
  thread_id: string;
  cp_number: number;
  created_at_ms: number;
  staged_at_seq: number;
  clear_seq: number;
  tokens_before: number | null;
  pinned: string | null;
  brief: string;
  mechanical_footer: string;
  next_step: string | null;
  trigger_kind: "agent" | "user_warm" | "overflow_recovery";
}

export function sanitizeFts5Query(raw: string): string {
  return raw
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => `"${token.replace(/"/g, '""')}"`)
    .join(" ");
}

export function normalizeTouchedPath(
  envPath: string | null | undefined,
  candidatePath: string,
): string {
  const trimmed = candidatePath.trim();
  if (!trimmed) return trimmed;
  if (envPath) {
    const relative = experimental_getRelativeHostPath({
      rootPath: envPath,
      candidatePath: trimmed,
    });
    if (relative !== null && relative.length > 0) {
      return relative;
    }
  }
  return trimmed;
}

function cleanDiffHeaderPath(rawPath: string): string | null {
  let cleaned = rawPath.trim();
  const tabIdx = cleaned.indexOf("\t");
  if (tabIdx !== -1) {
    cleaned = cleaned.slice(0, tabIdx).trim();
  }
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1);
  }
  if (!cleaned || cleaned === "/dev/null") {
    return null;
  }
  if (cleaned.startsWith("b/") || cleaned.startsWith("a/")) {
    cleaned = cleaned.slice(2);
  }
  return cleaned.length > 0 ? cleaned : null;
}

export function extractUnifiedDiffPaths(
  diff: string,
  envPath?: string | null,
): string[] {
  const paths = new Set<string>();
  const lines = diff.split(/\r?\n/);
  let pendingDeletedPath: string | null = null;

  for (const line of lines) {
    if (line.startsWith("--- ")) {
      pendingDeletedPath = cleanDiffHeaderPath(line.slice(4));
      continue;
    }
    if (line.startsWith("+++ ")) {
      const plusPath = cleanDiffHeaderPath(line.slice(4));
      const target = plusPath ?? pendingDeletedPath;
      pendingDeletedPath = null;
      if (target) {
        paths.add(normalizeTouchedPath(envPath, target));
      }
    }
  }
  return Array.from(paths);
}

function summarizeInputBlocks(
  blocks: ReadonlyArray<{
    type: string;
    visibility?: string;
    text?: string;
    path?: string;
    url?: string;
    name?: string;
  }>,
): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.visibility === "agent-only") continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "localFile") {
      parts.push(`[file: ${block.name ?? block.path ?? "attachment"}]`);
    } else if (block.type === "localImage") {
      parts.push(`[image: ${block.path ?? "image"}]`);
    } else if (block.type === "image") {
      parts.push(`[image: ${block.url ?? "url"}]`);
    }
  }
  return parts.join("\n").trim();
}

function safeJson(value: unknown, maxChars = 12_000): string {
  if (typeof value === "string") {
    return value.length > maxChars ? `${value.slice(0, maxChars)}\n…[truncated]` : value;
  }
  try {
    const text = JSON.stringify(value, null, 2);
    if (!text) return "";
    return text.length > maxChars ? `${text.slice(0, maxChars)}\n…[truncated]` : text;
  } catch {
    return String(value);
  }
}

export function eventRowToRecallEntry(
  row: ThreadEventRow,
  envPath?: string | null,
): RecallEntryInput | null {
  switch (row.type) {
    case "client/turn/requested": {
      const body = summarizeInputBlocks(row.data.input);
      if (!body) return null;
      const initiator = row.data.initiator === "user" ? "User" : `Turn (${row.data.initiator})`;
      return {
        threadId: row.threadId,
        seq: row.seq,
        createdAtMs: row.createdAt,
        kind: "user",
        toolName: null,
        touchedPaths: [],
        title: `${initiator} message`,
        body,
      };
    }

    case "turn/diff/updated": {
      const diff = row.data.diff ?? "";
      if (!diff.trim()) return null;
      const touched = extractUnifiedDiffPaths(diff, envPath);
      return {
        threadId: row.threadId,
        seq: row.seq,
        createdAtMs: row.createdAt,
        kind: "diff",
        toolName: "diff",
        touchedPaths: touched,
        title:
          touched.length > 0
            ? `Turn diff (${touched.length} ${touched.length === 1 ? "file" : "files"}): ${touched.slice(0, 4).join(", ")}`
            : "Turn diff",
        body: diff,
      };
    }

    case "item/completed": {
      const item = row.data.item;
      const subagentTag = item.parentToolCallId ? " [subagent]" : "";

      switch (item.type) {
        case "userMessage": {
          const body = summarizeInputBlocks(item.content);
          if (!body) return null;
          return {
            threadId: row.threadId,
            seq: row.seq,
            createdAtMs: row.createdAt,
            kind: "user",
            toolName: null,
            touchedPaths: [],
            title: `User message${subagentTag}`,
            body,
          };
        }

        case "agentMessage": {
          if (!item.text.trim()) return null;
          return {
            threadId: row.threadId,
            seq: row.seq,
            createdAtMs: row.createdAt,
            kind: "assistant",
            toolName: null,
            touchedPaths: [],
            title: `Assistant reply${subagentTag}`,
            body: item.text,
          };
        }

        case "commandExecution": {
          const exitStr =
            item.exitCode !== undefined ? ` (exit ${item.exitCode})` : ` (${item.status})`;
          const shortCmd =
            item.command.length > 90 ? `${item.command.slice(0, 89)}…` : item.command;
          const bodyParts = [`$ ${item.command}`, `cwd: ${item.cwd}`, `status: ${item.status}${exitStr}`];
          if (item.aggregatedOutput) {
            bodyParts.push("", item.aggregatedOutput);
          }
          return {
            threadId: row.threadId,
            seq: row.seq,
            createdAtMs: row.createdAt,
            kind: "tool",
            toolName: "commandExecution",
            touchedPaths: [],
            title: `Command: ${shortCmd}${exitStr}${subagentTag}`,
            body: bodyParts.join("\n"),
          };
        }

        case "fileChange": {
          const touchedSet = new Set<string>();
          const sections: string[] = [];
          for (const change of item.changes) {
            const normPath = normalizeTouchedPath(envPath, change.path);
            touchedSet.add(normPath);
            if (change.movePath) {
              touchedSet.add(normalizeTouchedPath(envPath, change.movePath));
            }
            const header = change.movePath
              ? `[${change.kind}] ${normPath} -> ${normalizeTouchedPath(envPath, change.movePath)}`
              : `[${change.kind}] ${normPath}`;
            sections.push(change.diff ? `${header}\n${change.diff}` : header);
          }
          if (item.error) {
            sections.push(`error: ${item.error}`);
          }
          const touched = Array.from(touchedSet);
          return {
            threadId: row.threadId,
            seq: row.seq,
            createdAtMs: row.createdAt,
            kind: "diff",
            toolName: "fileChange",
            touchedPaths: touched,
            title:
              touched.length > 0
                ? `File change: ${touched.slice(0, 4).join(", ")}${touched.length > 4 ? ` (+${touched.length - 4})` : ""}${subagentTag}`
                : `File change${subagentTag}`,
            body: sections.join("\n\n") || "(empty fileChange)",
          };
        }

        case "toolCall": {
          const fullTool = item.server ? `${item.server}.${item.tool}` : item.tool;
          const bodyParts: string[] = [`tool: ${fullTool}`, `status: ${item.status}`];
          if (item.arguments !== undefined) {
            bodyParts.push(`arguments:\n${safeJson(item.arguments, 4_000)}`);
          }
          if (item.error) {
            bodyParts.push(`error: ${item.error}`);
          }
          if (item.result !== undefined) {
            bodyParts.push(`result:\n${safeJson(item.result, 12_000)}`);
          }
          return {
            threadId: row.threadId,
            seq: row.seq,
            createdAtMs: row.createdAt,
            kind: "tool",
            toolName: fullTool,
            touchedPaths: [],
            title: `Tool: ${fullTool} (${item.status})${subagentTag}`,
            body: bodyParts.join("\n"),
          };
        }

        case "webSearch": {
          const q = item.queries.join("; ");
          return {
            threadId: row.threadId,
            seq: row.seq,
            createdAtMs: row.createdAt,
            kind: "tool",
            toolName: "webSearch",
            touchedPaths: [],
            title: `Web search: ${q.slice(0, 80)}${subagentTag}`,
            body: [q, item.resultText ?? ""].filter(Boolean).join("\n\n"),
          };
        }

        case "webFetch": {
          return {
            threadId: row.threadId,
            seq: row.seq,
            createdAtMs: row.createdAt,
            kind: "tool",
            toolName: "webFetch",
            touchedPaths: [],
            title: `Web fetch: ${item.url.slice(0, 80)}${subagentTag}`,
            body: [item.url, item.prompt ?? "", item.resultText ?? ""].filter(Boolean).join("\n\n"),
          };
        }

        case "search": {
          return {
            threadId: row.threadId,
            seq: row.seq,
            createdAtMs: row.createdAt,
            kind: "tool",
            toolName: "search",
            touchedPaths: [],
            title: `Search: ${item.query.slice(0, 80)}${subagentTag}`,
            body: `query: ${item.query}\nstatus: ${item.status}`,
          };
        }

        case "delegation": {
          return {
            threadId: row.threadId,
            seq: row.seq,
            createdAtMs: row.createdAt,
            kind: "tool",
            toolName: "delegation",
            touchedPaths: [],
            title: `Delegation (${item.status})${subagentTag}`,
            body: item.summary ?? `status: ${item.status}`,
          };
        }

        default:
          return null;
      }
    }

    case "thread/compacted":
      return {
        threadId: row.threadId,
        seq: row.seq,
        createdAtMs: row.createdAt,
        kind: "system",
        toolName: null,
        touchedPaths: [],
        title: "Provider context compacted",
        body: `Provider compacted session ${row.data.providerThreadId}.`,
      };

    case "thread/context/cleared":
      return {
        threadId: row.threadId,
        seq: row.seq,
        createdAtMs: row.createdAt,
        kind: "system",
        toolName: null,
        touchedPaths: [],
        title: "Thread context cleared",
        body: `Context cleared for session ${row.data.providerThreadId}.`,
      };

    case "system/thread/interrupted":
      return {
        threadId: row.threadId,
        seq: row.seq,
        createdAtMs: row.createdAt,
        kind: "system",
        toolName: null,
        touchedPaths: [],
        title: `Thread interrupted (${row.data.reason})`,
        body: `Interrupted: ${row.data.reason}${row.data.cause ? ` (${row.data.cause})` : ""}`,
      };

    case "provider/error":
      return {
        threadId: row.threadId,
        seq: row.seq,
        createdAtMs: row.createdAt,
        kind: "system",
        toolName: null,
        touchedPaths: [],
        title: "Provider error",
        body: row.data.message,
      };

    case "system/error":
      return {
        threadId: row.threadId,
        seq: row.seq,
        createdAtMs: row.createdAt,
        kind: "system",
        toolName: null,
        touchedPaths: [],
        title: "System error",
        body: row.data.message,
      };

    default:
      return null;
  }
}

export function insertRecallEntries(
  db: Database.Database,
  entries: readonly RecallEntryInput[],
): number {
  if (entries.length === 0) return 0;
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO recall_entries (
      thread_id, seq, created_at_ms, kind, tool_name, touched_paths, title, body
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let inserted = 0;
  const runBatch = db.transaction((rows: readonly RecallEntryInput[]) => {
    for (const entry of rows) {
      const info = stmt.run(
        entry.threadId,
        entry.seq,
        entry.createdAtMs,
        entry.kind,
        entry.toolName,
        entry.touchedPaths.length > 0 ? JSON.stringify(entry.touchedPaths) : null,
        entry.title,
        entry.body,
      );
      inserted += info.changes;
    }
  });
  runBatch(entries);
  return inserted;
}

export function indexThreadEvents(
  db: Database.Database,
  events: readonly ThreadEventRow[],
  envPath?: string | null,
): { inserted: number; maxSeq: number } {
  const entries: RecallEntryInput[] = [];
  let maxSeq = 0;
  for (const ev of events) {
    if (ev.seq > maxSeq) maxSeq = ev.seq;
    const entry = eventRowToRecallEntry(ev, envPath);
    if (entry) {
      entries.push(entry);
    }
  }
  const inserted = insertRecallEntries(db, entries);
  return { inserted, maxSeq };
}

function paginateText(text: string, offset: number, maxChars: number): string {
  const safeOffset = Math.max(0, offset);
  if (safeOffset >= text.length) {
    return `(offset ${safeOffset} is past end of content, total ${text.length} chars)`;
  }
  const reserve = 120;
  const budget = Math.max(200, maxChars - reserve);
  const slice = text.slice(safeOffset, safeOffset + budget);
  const nextOffset = safeOffset + slice.length;
  if (nextOffset < text.length) {
    return `${slice}\n\n[showing chars ${safeOffset}..${nextOffset} of ${text.length}; pass offset=${nextOffset} to continue]`;
  }
  return slice;
}

function formatSnippet(body: string, needleTerms: readonly string[], maxLen = 420): string {
  const normalized = body.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;

  const lower = normalized.toLowerCase();
  let hitPos = -1;
  for (const term of needleTerms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (hitPos === -1 || idx < hitPos)) {
      hitPos = idx;
    }
  }
  if (hitPos === -1) {
    return `${normalized.slice(0, maxLen - 1)}…`;
  }
  const start = Math.max(0, hitPos - Math.floor(maxLen / 3));
  const end = Math.min(normalized.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  return `${prefix}${normalized.slice(start, end)}${suffix}`;
}

function packLines(
  header: string,
  blocks: readonly string[],
  startOffset: number,
  totalAvailable: number,
  maxChars: number,
): string {
  const reserveFooter = 110;
  const limit = maxChars - reserveFooter;
  let out = header;
  let shown = 0;

  for (const block of blocks) {
    const candidate = out.length > 0 ? `${out}\n\n${block}` : block;
    if (candidate.length > limit) {
      if (shown === 0) {
        const remaining = Math.max(100, limit - out.length - 4);
        out = out.length > 0 ? `${out}\n\n${block.slice(0, remaining)}…` : `${block.slice(0, remaining)}…`;
        shown = 1;
      }
      break;
    }
    out = candidate;
    shown++;
  }

  const nextOffset = startOffset + shown;
  if (nextOffset < totalAvailable) {
    out += `\n\n[showing ${shown} result(s) from offset ${startOffset} of ${totalAvailable}; pass offset=${nextOffset} for more]`;
  }
  return out.slice(0, maxChars);
}

export function getTouchedFilesSummary(
  db: Database.Database,
  threadId: string,
): Array<{ path: string; seqs: number[] }> {
  const rows = db
    .prepare(
      `SELECT seq, touched_paths FROM recall_entries
       WHERE thread_id = ? AND touched_paths IS NOT NULL
       ORDER BY seq ASC`,
    )
    .all(threadId) as Array<{ seq: number; touched_paths: string }>;

  const map = new Map<string, number[]>();
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.touched_paths);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const item of parsed) {
      if (typeof item !== "string" || !item) continue;
      const existing = map.get(item);
      if (existing) {
        if (existing[existing.length - 1] !== row.seq) {
          existing.push(row.seq);
        }
      } else {
        map.set(item, [row.seq]);
      }
    }
  }
  return Array.from(map.entries()).map(([path, seqs]) => ({ path, seqs }));
}

function querySingleEntry(
  db: Database.Database,
  threadId: string,
  seq: number,
  offset: number,
  maxChars: number,
): string {
  const row = db
    .prepare(
      `SELECT rowid, thread_id, seq, created_at_ms, kind, tool_name, touched_paths, title, body
       FROM recall_entries WHERE thread_id = ? AND seq = ?`,
    )
    .get(threadId, seq) as RecallEntryRow | undefined;
  if (!row) {
    return `No indexed entry found at #${seq}.`;
  }
  const header = `#${row.seq} [${row.kind}${row.tool_name ? `:${row.tool_name}` : ""}] ${row.title}`;
  const pathsLine = row.touched_paths ? `\nTouched: ${row.touched_paths}` : "";
  const full = `${header}${pathsLine}\n\n${row.body}`;
  return paginateText(full, offset, maxChars);
}

function queryEntryRange(
  db: Database.Database,
  threadId: string,
  a: number,
  b: number,
  offset: number,
  maxChars: number,
): string {
  const low = Math.min(a, b);
  const high = Math.max(a, b);
  const rows = db
    .prepare(
      `SELECT rowid, thread_id, seq, created_at_ms, kind, tool_name, touched_paths, title, body
       FROM recall_entries
       WHERE thread_id = ? AND seq BETWEEN ? AND ?
       ORDER BY seq ASC`,
    )
    .all(threadId, low, high) as RecallEntryRow[];
  if (rows.length === 0) {
    return `No indexed entries between #${low} and #${high}.`;
  }
  const sliced = rows.slice(offset);
  if (sliced.length === 0) {
    return `Offset ${offset} is past the ${rows.length} entries in #${low}..#${high}.`;
  }
  const blocks = sliced.map(
    (r) =>
      `#${r.seq} [${r.kind}${r.tool_name ? `:${r.tool_name}` : ""}] ${r.title}\n${formatSnippet(r.body, [], 500)}`,
  );
  return packLines(
    `Entries #${low}..#${high} (${rows.length} total):`,
    blocks,
    offset,
    rows.length,
    maxChars,
  );
}

function queryCheckpoints(
  db: Database.Database,
  threadId: string,
  cpNumStr: string | undefined,
  offset: number,
  maxChars: number,
): string {
  if (cpNumStr) {
    const cpNum = Number(cpNumStr);
    const cp = db
      .prepare(`SELECT * FROM checkpoints WHERE thread_id = ? AND cp_number = ?`)
      .get(threadId, cpNum) as CheckpointRow | undefined;
    if (!cp) {
      return `Checkpoint #${cpNum} not found.`;
    }
    const parts = [
      `Checkpoint #${cp.cp_number} (${cp.trigger_kind}, staged #${cp.staged_at_seq}, cleared #${cp.clear_seq}${cp.tokens_before !== null ? `, tokens before: ${cp.tokens_before}` : ""})`,
    ];
    if (cp.pinned) {
      parts.push(`### Pinned\n${cp.pinned}`);
    }
    parts.push(`### Brief\n${cp.brief}`);
    parts.push(`### Mechanical Footer\n${cp.mechanical_footer}`);
    if (cp.next_step) {
      parts.push(`### Next Step\n${cp.next_step}`);
    }
    return paginateText(parts.join("\n\n"), offset, maxChars);
  }

  const cps = db
    .prepare(`SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY cp_number ASC`)
    .all(threadId) as CheckpointRow[];
  if (cps.length === 0) {
    return "No checkpoints recorded for this thread yet.";
  }
  const sliced = cps.slice(offset);
  if (sliced.length === 0) {
    return `Offset ${offset} is past the ${cps.length} checkpoint(s).`;
  }
  const blocks = sliced.map((cp) => {
    const tokensStr =
      cp.tokens_before !== null ? `${cp.tokens_before} tokens before` : "tokens n/a";
    return `CP #${cp.cp_number} (${cp.trigger_kind}, clear #${cp.clear_seq}, ${tokensStr})\n${formatSnippet(cp.brief, [], 300)}`;
  });
  return packLines(
    `Checkpoints (${cps.length} total, query "checkpoint:<N>" for full text):`,
    blocks,
    offset,
    cps.length,
    maxChars,
  );
}

function queryTouchedFiles(
  db: Database.Database,
  threadId: string,
  rawFilter: string | undefined,
  offset: number,
  maxChars: number,
): string {
  const filter = (rawFilter ?? "").trim().toLowerCase();
  const all = getTouchedFilesSummary(db, threadId);
  const filtered = filter
    ? all.filter((entry) => entry.path.toLowerCase().includes(filter))
    : all;
  if (filtered.length === 0) {
    return filter
      ? `No touched files matching "${rawFilter?.trim()}".`
      : "No touched files recorded for this thread yet.";
  }
  const sliced = filtered.slice(offset);
  if (sliced.length === 0) {
    return `Offset ${offset} is past the ${filtered.length} touched file(s).`;
  }
  const blocks = sliced.map(
    (item) => `- ${item.path} (${item.seqs.map((s) => `#${s}`).join(", ")})`,
  );
  return packLines(
    `Touched files (${filtered.length} matching):`,
    blocks,
    offset,
    filtered.length,
    maxChars,
  );
}

function currentSessionTag(seq: number, archiveCutoffSeq: number): string {
  return archiveCutoffSeq > 0 && seq > archiveCutoffSeq ? " (current session)" : "";
}

function resolveArchiveCutoffSeq(
  db: Database.Database,
  threadId: string,
  explicitCutoffSeq?: number,
): number {
  if (explicitCutoffSeq !== undefined) {
    return Number.isFinite(explicitCutoffSeq) && explicitCutoffSeq > 0
      ? Math.floor(explicitCutoffSeq)
      : 0;
  }
  const row = db
    .prepare(`SELECT applied_at_clear_seq FROM thread_state WHERE thread_id = ?`)
    .get(threadId) as { applied_at_clear_seq?: number } | undefined;
  return typeof row?.applied_at_clear_seq === "number" && row.applied_at_clear_seq > 0
    ? Math.floor(row.applied_at_clear_seq)
    : 0;
}

export interface RecallQueryOptions {
  /**
   * Event sequence of the latest context clear (`applied_at_clear_seq`).
   * When > 0, ranked searches return archived pre-clear entries (`seq <= archiveCutoffSeq`)
   * ahead of current-session entries (`seq > archiveCutoffSeq`), and label current-session hits.
   */
  archiveCutoffSeq?: number;
}

function queryDiffEntries(
  db: Database.Database,
  threadId: string,
  rawTerms: string | undefined,
  offset: number,
  maxChars: number,
  archiveCutoffSeq: number,
): string {
  const terms = (rawTerms ?? "").trim();
  if (!terms) {
    const rows = db
      .prepare(
        `SELECT rowid, thread_id, seq, created_at_ms, kind, tool_name, touched_paths, title, body
         FROM recall_entries
         WHERE thread_id = ? AND kind = 'diff'
         ORDER BY seq DESC
         LIMIT 25 OFFSET ?`,
      )
      .all(threadId, offset) as RecallEntryRow[];
    const countRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM recall_entries WHERE thread_id = ? AND kind = 'diff'`)
      .get(threadId) as { cnt: number };
    if (rows.length === 0) {
      return "No diff entries found for this thread.";
    }
    const blocks = rows.map(
      (r) =>
        `#${r.seq} [diff] ${r.title}${currentSessionTag(r.seq, archiveCutoffSeq)}\n${formatSnippet(r.body, [], 500)}`,
    );
    return packLines(
      `Diff entries (${countRow.cnt} total):`,
      blocks,
      offset,
      countRow.cnt,
      maxChars,
    );
  }

  const sanitized = sanitizeFts5Query(terms);
  const rows = db
    .prepare(
      `SELECT e.seq, e.kind, e.tool_name, e.title, e.body, bm25(recall_fts) AS rank
       FROM recall_fts
       JOIN recall_entries e ON e.rowid = recall_fts.rowid
       WHERE recall_fts MATCH ? AND e.thread_id = ? AND e.kind = 'diff'
       ORDER BY (CASE WHEN ? > 0 AND e.seq <= ? THEN 0 ELSE 1 END) ASC, rank ASC, e.seq DESC
       LIMIT 25 OFFSET ?`,
    )
    .all(sanitized, threadId, archiveCutoffSeq, archiveCutoffSeq, offset) as Array<{
    seq: number;
    kind: string;
    tool_name: string | null;
    title: string;
    body: string;
    rank: number;
  }>;
  if (rows.length === 0) {
    return `No diff entries matching ${terms}.`;
  }
  const needleTerms = terms.split(/\s+/).filter(Boolean);
  const blocks = rows.map(
    (r) =>
      `#${r.seq} [diff] ${r.title}${currentSessionTag(r.seq, archiveCutoffSeq)}\n${formatSnippet(r.body, needleTerms, 500)}`,
  );
  return packLines(
    `Diff matches for "${terms}":`,
    blocks,
    offset,
    offset + rows.length + (rows.length === 25 ? 1 : 0),
    maxChars,
  );
}

function queryRegexEntries(
  db: Database.Database,
  threadId: string,
  pattern: string,
  rawFlags: string,
  offset: number,
  maxChars: number,
  archiveCutoffSeq: number,
): string {
  // Strip 'g' and 'y' so stateful .exec() does not skip alternating matches.
  const safeFlags = rawFlags.replace(/[gy]/g, "");
  let re: RegExp;
  try {
    re = new RegExp(pattern, safeFlags);
  } catch (err) {
    return `Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`;
  }

  const allRows = db
    .prepare(
      `SELECT rowid, thread_id, seq, created_at_ms, kind, tool_name, touched_paths, title, body
       FROM recall_entries WHERE thread_id = ? ORDER BY seq ASC`,
    )
    .all(threadId) as RecallEntryRow[];

  const matched: Array<{ row: RecallEntryRow; matchText: string }> = [];
  for (const row of allRows) {
    const m =
      re.exec(row.body) ??
      re.exec(row.title) ??
      (row.touched_paths ? re.exec(row.touched_paths) : null);
    if (m) {
      matched.push({ row, matchText: m[0] });
    }
  }
  if (matched.length === 0) {
    return `No entries matching /${pattern}/${rawFlags}.`;
  }
  const sliced = matched.slice(offset);
  if (sliced.length === 0) {
    return `Offset ${offset} is past the ${matched.length} regex match(es).`;
  }
  const blocks = sliced.map(
    ({ row, matchText }) =>
      `#${row.seq} [${row.kind}${row.tool_name ? `:${row.tool_name}` : ""}] ${row.title}${currentSessionTag(row.seq, archiveCutoffSeq)}\n${formatSnippet(row.body, matchText ? [matchText] : [], 450)}`,
  );
  return packLines(
    `Regex /${pattern}/${rawFlags} (${matched.length} matches):`,
    blocks,
    offset,
    matched.length,
    maxChars,
  );
}

function queryBm25Entries(
  db: Database.Database,
  threadId: string,
  query: string,
  offset: number,
  maxChars: number,
  archiveCutoffSeq: number,
): string {
  const sanitized = sanitizeFts5Query(query);
  if (!sanitized) {
    return "Query must contain at least one search term.";
  }

  const rows = db
    .prepare(
      `SELECT e.seq, e.kind, e.tool_name, e.title, e.body, bm25(recall_fts) AS rank
       FROM recall_fts
       JOIN recall_entries e ON e.rowid = recall_fts.rowid
       WHERE recall_fts MATCH ? AND e.thread_id = ?
       ORDER BY (CASE WHEN ? > 0 AND e.seq <= ? THEN 0 ELSE 1 END) ASC, rank ASC, e.seq DESC
       LIMIT 25 OFFSET ?`,
    )
    .all(sanitized, threadId, archiveCutoffSeq, archiveCutoffSeq, offset) as Array<{
    seq: number;
    kind: string;
    tool_name: string | null;
    title: string;
    body: string;
    rank: number;
  }>;

  if (rows.length === 0) {
    return `No recall matches for "${query}".`;
  }

  const needleTerms = query.split(/\s+/).filter(Boolean);
  const blocks = rows.map(
    (r) =>
      `#${r.seq} [${r.kind}${r.tool_name ? `:${r.tool_name}` : ""}] ${r.title}${currentSessionTag(r.seq, archiveCutoffSeq)}\n${formatSnippet(r.body, needleTerms, 420)}`,
  );
  return packLines(
    `Recall results for "${query}" (use "#<seq>" to inspect any entry in full):`,
    blocks,
    offset,
    offset + rows.length + (rows.length === 25 ? 1 : 0),
    maxChars,
  );
}

export function runRecallQuery(
  db: Database.Database,
  threadId: string,
  rawQuery: string,
  offset = 0,
  maxChars = RECALL_MAX_CHARS,
  options?: RecallQueryOptions,
): string {
  const query = rawQuery.trim();
  const safeOffset = Math.max(0, Math.floor(offset));

  const singleSeqMatch = /^#(\d+)$/.exec(query);
  if (singleSeqMatch) {
    return querySingleEntry(db, threadId, Number(singleSeqMatch[1]), safeOffset, maxChars);
  }

  const rangeMatch = /^#(\d+)\.\.#?(\d+)$/.exec(query);
  if (rangeMatch) {
    return queryEntryRange(
      db,
      threadId,
      Number(rangeMatch[1]),
      Number(rangeMatch[2]),
      safeOffset,
      maxChars,
    );
  }

  const cpMatch = /^checkpoint(?::(\d+))?$/i.exec(query);
  if (cpMatch) {
    return queryCheckpoints(db, threadId, cpMatch[1], safeOffset, maxChars);
  }

  const touchedMatch = /^mode:touched(?:\s+(.*))?$/i.exec(query);
  if (touchedMatch) {
    return queryTouchedFiles(db, threadId, touchedMatch[1], safeOffset, maxChars);
  }

  const archiveCutoffSeq = resolveArchiveCutoffSeq(db, threadId, options?.archiveCutoffSeq);

  const diffMatch = /^mode:diff(?:\s+(.*))?$/i.exec(query);
  if (diffMatch) {
    return queryDiffEntries(
      db,
      threadId,
      diffMatch[1],
      safeOffset,
      maxChars,
      archiveCutoffSeq,
    );
  }

  const regexMatch = /^\/(.+)\/([gimsuy]*)$/.exec(query);
  if (regexMatch) {
    return queryRegexEntries(
      db,
      threadId,
      regexMatch[1]!,
      regexMatch[2] || "i",
      safeOffset,
      maxChars,
      archiveCutoffSeq,
    );
  }

  return queryBm25Entries(db, threadId, query, safeOffset, maxChars, archiveCutoffSeq);
}
