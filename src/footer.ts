import type Database from "better-sqlite3";
import {
  DEFAULT_CHECKPOINT_THRESHOLD,
  DEFAULT_CHECKPOINT_TOKENS,
  formatCompactTokens,
  parseCheckpointThreshold,
} from "./contract.js";
import { getTouchedFilesSummary, type RecallEntryRow } from "./recall.js";

export const MAX_INSTRUCTIONS_BYTES = 16 * 1024;
export const MAX_LAST_REPLY_CHARS = 2_000;

export function buildStandingContract(
  checkpointThreshold: string = DEFAULT_CHECKPOINT_THRESHOLD,
): string {
  const parsed =
    parseCheckpointThreshold(checkpointThreshold) ?? {
      kind: "tokens" as const,
      tokens: DEFAULT_CHECKPOINT_TOKENS,
    };

  let policyLine: string;
  if (parsed.kind === "off") {
    policyLine =
      "- Call `freehand_checkpoint({ brief, pinned?, next_step?, force? })` at clean phase boundaries to drop stale context and stay ahead of CLI auto-compaction when shedding dead context outweighs resetting the warm prompt cache.";
  } else if (parsed.kind === "tokens") {
    const softLabel = formatCompactTokens(parsed.tokens);
    const urgentLabel = formatCompactTokens(Math.round(parsed.tokens * 1.2));
    policyLine = `- Proactively call \`freehand_checkpoint({ brief, pinned?, next_step?, force? })\` to reset into a fresh session with your own working memory instead of letting CLI auto-compaction hit mid-task. Keep the warm prompt cache while well below ${softLabel} tokens unless you just finished a noisy dead-end or log-dump phase. Past ~${softLabel} tokens (or ~85% of the auto-compact ceiling on smaller models), checkpoint at the next clean phase boundary (after exploration/debugging, before implementation, or between milestones); past ~${urgentLabel} tokens (or ~90% of the ceiling), checkpoint before starting new multi-step work.`;
  } else {
    const keepCachePct = Math.max(10, parsed.percent - 15);
    const urgentPct = Math.max(parsed.percent, Math.min(92, parsed.percent + 15));
    policyLine = `- Proactively call \`freehand_checkpoint({ brief, pinned?, next_step?, force? })\` to reset into a fresh session with your own working memory instead of letting CLI auto-compaction hit mid-task. Below ~${keepCachePct}% of the auto-compact ceiling, keep the warm prompt cache unless you just finished a noisy dead-end or log-dump phase. Past ~${parsed.percent}%, checkpoint at the next clean phase boundary (after exploration/debugging, before implementation, or between milestones); past ~${urgentPct}%, checkpoint before starting new multi-step work.`;
  }

  return [
    "## FreeHand Context & Working Memory",
    "- `[meter]` lines report live context occupancy against this CLI's auto-compact ceiling, cache hit share, checkpoint count, and elapsed turn time.",
    policyLine,
    "- `freehand_checkpoint` saves `brief` (current state, key decisions, exact paths/symbols, dead ends) and sticky `pinned` invariants (goal & hard user constraints; omit to keep prior). Pass `next_step` to auto-continue in the fresh session (reply with a short status line), or omit it to wait for the user (reply normally with your full answer); either way, make no further tool calls after staging—BB clears the session once your turn ends.",
    "- Call `freehand_recall({ query, offset? })` after a reset to inspect pre-checkpoint history verbatim (`#seq`, `#A..B`, `checkpoint[:K]`, `mode:touched [path]`, `mode:diff <terms>`, `/regex/`, or FTS terms).",
  ].join("\n");
}

export const STANDING_CONTRACT_LINES = buildStandingContract();

export interface CarriedBackgroundCommand {
  description: string;
  command?: string | null;
  outputFile?: string | null;
}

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
  carriedBackgroundCommands?: readonly CarriedBackgroundCommand[];
  abortedSubagents?: readonly string[];
}

const TRUNCATION_SUFFIX = "\n…[truncated to 16 KiB]";

function summarizeTrailingAction(row: RecallEntryRow): string {
  if (row.tool_name === "commandExecution") {
    return row.title.replace(/^Command:\s*/, "Ran `").replace(/ \((exit \d+|[^)]+)\)$/, "` ($1)");
  }
  return row.title;
}

function formatTouchedFilesLine(db: Database.Database, threadId: string): string | null {
  const touched = getTouchedFilesSummary(db, threadId);
  if (touched.length === 0) return null;
  const maxDisplay = 20;
  const formatted = touched.slice(0, maxDisplay).map((entry) => {
    const seqList = entry.seqs.slice(-4).map((s) => `#${s}`).join(", ");
    const moreSeq = entry.seqs.length > 4 ? `…+${entry.seqs.length - 4}` : "";
    return `\`${entry.path}\` (${seqList}${moreSeq})`;
  });
  const extraFiles = touched.length > maxDisplay ? `, +${touched.length - maxDisplay} more` : "";
  return `- **Touched files (${touched.length}):** ${formatted.join(", ")}${extraFiles}`;
}

function formatTrailingActionsLine(
  db: Database.Database,
  threadId: string,
  stagedAtSeq: number,
  idleSeq: number,
): string | null {
  if (stagedAtSeq <= 0 || idleSeq <= stagedAtSeq) return null;
  const trailing = db
    .prepare(
      `SELECT rowid, thread_id, seq, created_at_ms, kind, tool_name, touched_paths, title, body
       FROM recall_entries
       WHERE thread_id = ? AND seq > ? AND seq <= ? AND kind IN ('tool', 'diff')
         AND COALESCE(tool_name, '') NOT LIKE '%freehand_checkpoint%'
       ORDER BY seq ASC
       LIMIT 12`,
    )
    .all(threadId, stagedAtSeq, idleSeq) as RecallEntryRow[];

  if (trailing.length === 0) return null;
  const firstSeq = trailing[0]!.seq;
  const lastSeq = trailing[trailing.length - 1]!.seq;
  const rangeLabel = firstSeq === lastSeq ? `#${firstSeq}` : `#${firstSeq}..#${lastSeq}`;
  const summaries = trailing.map(summarizeTrailingAction).join("; ");
  return `- **Post-checkpoint actions (${rangeLabel}):** ${summaries}.`;
}

function formatPausedNextStepLine(pausedNextStep: string | null | undefined): string | null {
  if (!pausedNextStep || pausedNextStep.trim().length === 0) return null;
  return `- **Planned next_step (paused for user):** ${pausedNextStep.trim().slice(0, 800)}`;
}

function formatCarriedBackgroundCommandsLine(
  commands: readonly CarriedBackgroundCommand[] | undefined,
): string | null {
  if (!commands || commands.length === 0) return null;
  const maxDisplay = 6;
  const entries = commands.slice(0, maxDisplay).map((entry) => {
    const details: string[] = [];
    if (entry.command && entry.command.trim().length > 0) {
      const oneLine = entry.command.replace(/\s+/g, " ").trim();
      const boundedCmd = oneLine.length > 140 ? `${oneLine.slice(0, 139)}…` : oneLine;
      details.push(`\`${boundedCmd.replace(/`/g, "'")}\``);
    }
    if (entry.outputFile && entry.outputFile.trim().length > 0) {
      details.push(`log: \`${entry.outputFile.trim()}\``);
    }
    const detailSuffix = details.length > 0 ? ` (${details.join(", ")})` : "";
    return `"${entry.description}"${detailSuffix}`;
  });
  const extra =
    commands.length > maxDisplay ? `, +${commands.length - maxDisplay} more` : "";
  return `- **Carried-over background commands (${commands.length}):** ${entries.join("; ")}${extra}. Provider task handle reset on clear; detached daemons stay up (inspect log/port/PID directly or restart if terminated).`;
}

function formatAbortedSubagentsLine(
  subagents: readonly string[] | undefined,
): string | null {
  if (!subagents || subagents.length === 0) return null;
  const maxDisplay = 6;
  const shown = subagents
    .slice(0, maxDisplay)
    .map((desc) => `"${desc}"`)
    .join(", ");
  const extra =
    subagents.length > maxDisplay ? `, +${subagents.length - maxDisplay} more` : "";
  return `- **Aborted background subagents on clear (${subagents.length}):** ${shown}${extra}.`;
}

function formatLastReplyLine(
  willAutoContinue: boolean,
  lastAssistantText: string | null | undefined,
  lastAssistantSeq: number | null | undefined,
): string | null {
  if (willAutoContinue || !lastAssistantText || lastAssistantText.trim().length === 0) {
    return null;
  }
  const trimmed = lastAssistantText.trim();
  const bounded =
    trimmed.length > MAX_LAST_REPLY_CHARS
      ? `${trimmed.slice(0, MAX_LAST_REPLY_CHARS - 1)}…`
      : trimmed;
  const seqTag = lastAssistantSeq ? ` (#${lastAssistantSeq})` : "";
  const quoted = bounded
    .split(/\r?\n/)
    .map((l) => `  > ${l}`)
    .join("\n");
  return `- **Last reply shown to user${seqTag}:**\n${quoted}`;
}

function formatArchiveLine(
  db: Database.Database,
  threadId: string,
  idleSeq: number,
  checkpointCount: number,
): string {
  const maxSeqRow = db
    .prepare(`SELECT MAX(seq) AS max_seq FROM recall_entries WHERE thread_id = ?`)
    .get(threadId) as { max_seq: number | null };
  const archiveEnd = Math.max(idleSeq, maxSeqRow.max_seq ?? 0);
  const cpLabel =
    checkpointCount > 1
      ? `CP #1..#${checkpointCount}`
      : `CP #${Math.max(1, checkpointCount)}`;
  const eventLabel = archiveEnd > 0 ? `Events \`#1..#${archiveEnd}\`` : "Prior events";
  return `- **Archive:** ${eventLabel} and prior checkpoints \`${cpLabel}\` available via \`freehand_recall\`.`;
}

export function compileMechanicalFooter(args: CompileFooterArgs): string {
  const candidates = [
    formatTouchedFilesLine(args.db, args.threadId),
    formatCarriedBackgroundCommandsLine(args.carriedBackgroundCommands),
    formatAbortedSubagentsLine(args.abortedSubagents),
    formatTrailingActionsLine(args.db, args.threadId, args.stagedAtSeq, args.idleSeq),
    formatPausedNextStepLine(args.pausedNextStep),
    formatLastReplyLine(args.willAutoContinue, args.lastAssistantText, args.lastAssistantSeq),
    formatArchiveLine(args.db, args.threadId, args.idleSeq, args.checkpointCount),
  ];
  return candidates.filter((line): line is string => line !== null).join("\n");
}

function truncateUtf8Safe(text: string, maxBytes: number): string {
  const budget = maxBytes - Buffer.byteLength(TRUNCATION_SUFFIX, "utf8");
  let out = text.slice(0, budget);
  while (Buffer.byteLength(out, "utf8") > budget) {
    const excessBytes = Buffer.byteLength(out, "utf8") - budget;
    const step = Math.max(1, Math.ceil(excessBytes / 3));
    out = out.slice(0, Math.max(0, out.length - step));
  }
  if (out.length > 0) {
    const lastCode = out.charCodeAt(out.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      out = out.slice(0, -1);
    }
  }
  return `${out}${TRUNCATION_SUFFIX}`;
}

export function buildConfiguredInstructions(params: {
  includeContract: boolean;
  checkpointThreshold?: string;
  activeMemory: boolean;
  checkpointCount: number;
  pinned: string | null;
  brief: string | null;
  mechanicalFooter: string | null;
}): string {
  const sections: string[] = [];

  if (params.includeContract) {
    sections.push(buildStandingContract(params.checkpointThreshold));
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

  return truncateUtf8Safe(combined, MAX_INSTRUCTIONS_BYTES);
}
