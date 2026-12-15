import type Database from "better-sqlite3";
import { getTouchedFilesSummary, type RecallEntryRow } from "./recall.js";

export const MAX_INSTRUCTIONS_BYTES = 16 * 1024;
export const MAX_LAST_REPLY_CHARS = 2_000;

export const STANDING_CONTRACT_LINES = [
  "## FreeHand Context & Working Memory",
  "- `[meter]` lines report your current context usage, cache hit share, checkpoint count, and elapsed turn time.",
  "- Calling `freehand_checkpoint` saves your working memory (`pinned` + `brief`), clears the live session (resetting the warm prompt cache), and starts fresh—use it at natural phase boundaries only when shedding dead context is worth a cold session start, then end your turn without further tool calls.",
  "- All pre-checkpoint events, outputs, diffs, and earlier checkpoints remain searchable verbatim via `freehand_recall`.",
].join("\n");

export interface CompileFooterArgs {
  db: Database.Database;
  threadId: string;
  stagedAtSeq: number;
  idleSeq: number;
  checkpointCount: number;
  willAutoContinue: boolean;
  lastAssistantText?: string | null;
  lastAssistantSeq?: number | null;
  pausedNextStep?: string | null;
}

function summarizeTrailingAction(row: RecallEntryRow): string {
  if (row.tool_name === "commandExecution") {
    return row.title.replace(/^Command:\s*/, "Ran `").replace(/ \((exit \d+|[^)]+)\)$/, "` ($1)");
  }
  if (row.tool_name === "fileChange") {
    return row.title;
  }
  return row.title;
}

export function compileMechanicalFooter(args: CompileFooterArgs): string {
  const lines: string[] = [];

  // 1. Touched files across the thread
  const touched = getTouchedFilesSummary(args.db, args.threadId);
  if (touched.length > 0) {
    const maxDisplay = 20;
    const formatted = touched.slice(0, maxDisplay).map((entry) => {
      const seqList = entry.seqs.slice(-4).map((s) => `#${s}`).join(", ");
      const moreSeq = entry.seqs.length > 4 ? `…+${entry.seqs.length - 4}` : "";
      return `\`${entry.path}\` (${seqList}${moreSeq})`;
    });
    const extraFiles = touched.length > maxDisplay ? `, +${touched.length - maxDisplay} more` : "";
    lines.push(`- **Touched files (${touched.length}):** ${formatted.join(", ")}${extraFiles}`);
  }

  // 2. Trailing actions between stagedAtSeq and idleSeq
  if (args.stagedAtSeq > 0 && args.idleSeq > args.stagedAtSeq) {
    const trailing = args.db
      .prepare(
        `SELECT rowid, thread_id, seq, created_at_ms, kind, tool_name, touched_paths, title, body
         FROM recall_entries
         WHERE thread_id = ? AND seq > ? AND seq <= ? AND kind IN ('tool', 'diff')
           AND COALESCE(tool_name, '') NOT LIKE '%freehand_checkpoint%'
         ORDER BY seq ASC
         LIMIT 12`,
      )
      .all(args.threadId, args.stagedAtSeq, args.idleSeq) as RecallEntryRow[];

    if (trailing.length > 0) {
      const firstSeq = trailing[0]!.seq;
      const lastSeq = trailing[trailing.length - 1]!.seq;
      const rangeLabel = firstSeq === lastSeq ? `#${firstSeq}` : `#${firstSeq}..#${lastSeq}`;
      const summaries = trailing.map(summarizeTrailingAction).join("; ");
      lines.push(`- **Post-checkpoint actions (${rangeLabel}):** ${summaries}.`);
    }
  }

  // 3. Planned next step when paused for user or hop-capped
  if (args.pausedNextStep && args.pausedNextStep.trim().length > 0) {
    const bounded = args.pausedNextStep.trim().slice(0, 800);
    lines.push(`- **Planned next_step (paused for user):** ${bounded}`);
  }

  // 4. Bounded lastAssistantText when yielding to the user
  if (!args.willAutoContinue && args.lastAssistantText && args.lastAssistantText.trim().length > 0) {
    const trimmed = args.lastAssistantText.trim();
    const bounded =
      trimmed.length > MAX_LAST_REPLY_CHARS
        ? `${trimmed.slice(0, MAX_LAST_REPLY_CHARS - 1)}…`
        : trimmed;
    const seqTag = args.lastAssistantSeq ? ` (#${args.lastAssistantSeq})` : "";
    const quoted = bounded
      .split(/\r?\n/)
      .map((l) => `  > ${l}`)
      .join("\n");
    lines.push(`- **Last reply shown to user${seqTag}:**\n${quoted}`);
  }

  // 5. Lossless archive pointer
  const maxSeqRow = args.db
    .prepare(`SELECT MAX(seq) AS max_seq FROM recall_entries WHERE thread_id = ?`)
    .get(args.threadId) as { max_seq: number | null };
  const archiveEnd = Math.max(args.idleSeq, maxSeqRow.max_seq ?? 0);
  const cpLabel =
    args.checkpointCount > 1
      ? `CP #1..#${args.checkpointCount}`
      : `CP #${Math.max(1, args.checkpointCount)}`;
  const eventLabel = archiveEnd > 0 ? `Events \`#1..#${archiveEnd}\`` : "Prior events";
  lines.push(`- **Archive:** ${eventLabel} and prior checkpoints \`${cpLabel}\` available via \`freehand_recall\`.`);

  return lines.join("\n");
}

export function buildConfiguredInstructions(params: {
  includeContract: boolean;
  activeMemory: boolean;
  checkpointCount: number;
  pinned: string | null;
  brief: string | null;
  mechanicalFooter: string | null;
}): string {
  const sections: string[] = [];

  if (params.includeContract) {
    sections.push(STANDING_CONTRACT_LINES);
  }

  if (params.activeMemory && params.checkpointCount >= 1) {
    if (params.pinned && params.pinned.trim().length > 0) {
      sections.push(
        `### Pinned Goal & Constraints (carries forward automatically; pass \`pinned\` to revise)\n${params.pinned.trim()}`,
      );
    }
    if (params.brief && params.brief.trim().length > 0) {
      sections.push(
        `### Active Working Brief (Checkpoint #${params.checkpointCount})\n${params.brief.trim()}`,
      );
    }
    if (params.mechanicalFooter && params.mechanicalFooter.trim().length > 0) {
      sections.push(`### Mechanical Ground Truth (recorded by BB)\n${params.mechanicalFooter.trim()}`);
    }
  }

  const combined = sections.join("\n\n");
  if (Buffer.byteLength(combined, "utf8") <= MAX_INSTRUCTIONS_BYTES) {
    return combined;
  }

  // Respect the 16 KiB budget cleanly by truncating from the end.
  let out = combined.slice(0, MAX_INSTRUCTIONS_BYTES - 32);
  while (Buffer.byteLength(out, "utf8") > MAX_INSTRUCTIONS_BYTES - 32) {
    out = out.slice(0, out.length - 64);
  }
  return `${out}\n…[truncated to 16 KiB]`;
}
