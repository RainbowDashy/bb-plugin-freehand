import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildConfiguredInstructions,
  buildStandingContract,
  compileMechanicalFooter,
  MAX_INSTRUCTIONS_BYTES,
} from "../src/footer.js";
import {
  FREEHAND_MIGRATIONS,
  RECALL_MAX_CHARS,
  eventRowToRecallEntry,
  extractUnifiedDiffPaths,
  getTouchedFilesSummary,
  indexThreadEvents,
  insertRecallEntries,
  runRecallQuery,
  sanitizeFts5Query,
  type ThreadEventRow,
} from "../src/recall.js";

function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  for (const sql of FREEHAND_MIGRATIONS) {
    db.exec(sql);
  }
  return db;
}

describe("recall FTS5 store, sanitization, and footer compiler", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    db.close();
  });

  it("sanitizes FTS5 queries with hyphens, slashes, colons, ++, quotes, and operators", () => {
    expect(sanitizeFts5Query("bb-freehand src/server.ts")).toBe(
      '"bb-freehand" "src/server.ts"',
    );
    expect(sanitizeFts5Query('mode:foo c++ "quoted" NOT (a*)')).toBe(
      '"mode:foo" "c++" """quoted""" "NOT" "(a*)"',
    );
  });

  it("indexes via external-content FTS5 triggers and cleans recall_fts on DELETE", () => {
    insertRecallEntries(db, [
      {
        threadId: "thr_1",
        seq: 10,
        createdAtMs: 1_000,
        kind: "tool",
        toolName: "commandExecution",
        touchedPaths: [],
        title: "Command: pnpm test",
        body: "Tested bb-freehand in src/server.ts with c++ bindings and mode:foo flag.",
      },
      {
        threadId: "thr_1",
        seq: 11,
        createdAtMs: 2_000,
        kind: "assistant",
        toolName: null,
        touchedPaths: [],
        title: "Assistant reply",
        body: 'Discussed "quoted" literal and src/server.ts lifecycle.',
      },
    ]);

    for (const trickyQuery of [
      "bb-freehand",
      "src/server.ts",
      "mode:foo",
      "c++",
      '"quoted"',
      "NOT OR (bb-freehand*)",
    ]) {
      expect(() => runRecallQuery(db, "thr_1", trickyQuery)).not.toThrow();
    }

    const hit = runRecallQuery(db, "thr_1", "bb-freehand src/server.ts");
    expect(hit).toContain("#10");

    // Delete entry and confirm AFTER DELETE trigger removes it from recall_fts cleanly.
    db.prepare(`DELETE FROM recall_entries WHERE thread_id = ? AND seq = ?`).run("thr_1", 10);
    const afterDelete = runRecallQuery(db, "thr_1", "bb-freehand");
    expect(afterDelete).toContain("No recall matches");
  });

  it("supports #seq paging, #A..B ranges, checkpoint:K, mode:touched, mode:diff, and /regex/", () => {
    const bigPayload = "X".repeat(14_000);
    insertRecallEntries(db, [
      {
        threadId: "thr_2",
        seq: 1,
        createdAtMs: 1_000,
        kind: "user",
        toolName: null,
        touchedPaths: [],
        title: "User message",
        body: "Please implement FTS5 recall and fix bug ERR_4091.",
      },
      {
        threadId: "thr_2",
        seq: 2,
        createdAtMs: 2_000,
        kind: "tool",
        toolName: "commandExecution",
        touchedPaths: [],
        title: "Command: dump logs",
        body: bigPayload,
      },
      {
        threadId: "thr_2",
        seq: 3,
        createdAtMs: 3_000,
        kind: "diff",
        toolName: "fileChange",
        touchedPaths: ["src/server.ts", "src/recall.ts"],
        title: "File change: src/server.ts, src/recall.ts",
        body: "+export function sanitizeFts5Query() {}\n+const errCode = 'ERR_4091';",
      },
    ]);

    db.prepare(
      `INSERT INTO checkpoints (
         thread_id, cp_number, created_at_ms, staged_at_seq, clear_seq,
         tokens_before, pinned, brief, mechanical_footer, next_step, trigger_kind
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "thr_2",
      1,
      4_000,
      3,
      4,
      82_500,
      "Keep schema under 800 bytes",
      "Finished Milestone 1 FTS5 indexing.",
      "- **Archive:** Events `#1..#3`",
      "Start Milestone 2",
      "agent",
    );

    // #seq pagination <= 6,000 chars
    const page1 = runRecallQuery(db, "thr_2", "#2", 0);
    expect(page1.length).toBeLessThanOrEqual(RECALL_MAX_CHARS);
    expect(page1).toContain("pass offset=");
    const offsetMatch = /pass offset=(\d+)/.exec(page1);
    expect(offsetMatch).not.toBeNull();
    const page2 = runRecallQuery(db, "thr_2", "#2", Number(offsetMatch![1]));
    expect(page2.length).toBeLessThanOrEqual(RECALL_MAX_CHARS);
    expect(page2).toContain("XXX");

    // #A..B range
    const rangeRes = runRecallQuery(db, "thr_2", "#1..3");
    expect(rangeRes).toContain("#1");
    expect(rangeRes).toContain("#2");
    expect(rangeRes).toContain("#3");

    // checkpoint list & checkpoint:1
    const cpList = runRecallQuery(db, "thr_2", "checkpoint");
    expect(cpList).toContain("CP #1");
    expect(cpList).toContain("82500 tokens before");
    const cpOne = runRecallQuery(db, "thr_2", "checkpoint:1");
    expect(cpOne).toContain("Keep schema under 800 bytes");
    expect(cpOne).toContain("Finished Milestone 1 FTS5 indexing.");

    // mode:touched with and without filter
    const allTouched = runRecallQuery(db, "thr_2", "mode:touched");
    expect(allTouched).toContain("src/server.ts (#3)");
    expect(allTouched).toContain("src/recall.ts (#3)");
    const filteredTouched = runRecallQuery(db, "thr_2", "mode:touched recall");
    expect(filteredTouched).toContain("src/recall.ts");
    expect(filteredTouched).not.toContain("src/server.ts");

    // mode:diff
    const diffSearch = runRecallQuery(db, "thr_2", "mode:diff sanitizeFts5Query");
    expect(diffSearch).toContain("#3 [diff]");
    expect(diffSearch).toContain("sanitizeFts5Query");

    // /regex/
    const regexSearch = runRecallQuery(db, "thr_2", "/ERR_\\d{4}/");
    expect(regexSearch).toContain("#1");
    expect(regexSearch).toContain("#3");
    expect(runRecallQuery(db, "thr_2", "/[invalid/")).toContain("Invalid regular expression");
  });

  it("extracts touched paths from fileChange and turn/diff/updated with null-safe relative fallback", () => {
    const envPath = "/workspace/repo";
    const events: ThreadEventRow[] = [
      {
        id: "ev_1",
        threadId: "thr_3",
        seq: 12,
        createdAt: 1_000,
        scope: { kind: "turn", turnId: "t1" },
        type: "item/completed",
        data: {
          providerThreadId: "pt_1",
          item: {
            type: "fileChange",
            id: "fc_1",
            status: "completed",
            approvalStatus: null,
            changes: [
              {
                kind: "update",
                path: "/workspace/repo/src/server.ts",
                diff: "+const a = 1;",
              },
              {
                kind: "add",
                path: "/sibling-checkout/shared.ts",
                diff: "+export const s = true;",
              },
            ],
          },
        },
      },
      {
        id: "ev_2",
        threadId: "thr_3",
        seq: 18,
        createdAt: 2_000,
        scope: { kind: "turn", turnId: "t1" },
        type: "turn/diff/updated",
        data: {
          providerThreadId: "pt_1",
          diff: [
            "diff --git a/src/host.ts b/src/host.ts",
            "--- a/src/host.ts",
            "+++ b/src/host.ts",
            "@@ -1 +1 @@",
            "-old",
            "+new",
            "diff --git a/obsolete.ts b/obsolete.ts",
            "--- a/obsolete.ts",
            "+++ /dev/null",
          ].join("\n"),
        },
      },
    ];

    indexThreadEvents(db, events, envPath);
    const summary = getTouchedFilesSummary(db, "thr_3");
    const byPath = new Map(summary.map((s) => [s.path, s.seqs]));
    expect(byPath.get("src/server.ts")).toEqual([12]);
    // Sibling path outside root falls back to candidatePath instead of dropping.
    expect(byPath.get("/sibling-checkout/shared.ts")).toEqual([12]);
    expect(byPath.get("src/host.ts")).toEqual([18]);
    expect(byPath.get("obsolete.ts")).toEqual([18]);

    expect(extractUnifiedDiffPaths("--- a/foo.ts\n+++ b/foo.ts\n")).toEqual(["foo.ts"]);
  });

  it("compiles deterministic mechanical footer with trailing ops and bounded lastAssistantText", () => {
    insertRecallEntries(db, [
      {
        threadId: "thr_4",
        seq: 50,
        createdAtMs: 1_000,
        kind: "diff",
        toolName: "fileChange",
        touchedPaths: ["src/server.ts"],
        title: "File change: src/server.ts",
        body: "+ok",
      },
      {
        threadId: "thr_4",
        seq: 55,
        createdAtMs: 2_000,
        kind: "tool",
        toolName: "commandExecution",
        touchedPaths: [],
        title: "Command: npm run typecheck (exit 0)",
        body: "ok",
      },
    ]);

    const longReply = "R".repeat(2_500);
    const footerYield = compileMechanicalFooter({
      db,
      threadId: "thr_4",
      stagedAtSeq: 52,
      idleSeq: 56,
      checkpointCount: 2,
      willAutoContinue: false,
      lastAssistantText: longReply,
      lastAssistantSeq: 56,
      pausedNextStep: "Run integration tests",
    });

    expect(footerYield).toContain("**Touched files (1):** `src/server.ts` (#50)");
    expect(footerYield).toContain("**Post-checkpoint actions (#55):** Ran `npm run typecheck` (exit 0).");
    expect(footerYield).toContain("**Planned next_step (paused for user):** Run integration tests");
    expect(footerYield).toContain("**Last reply shown to user (#56):**");
    expect(footerYield).toContain("…");
    expect(footerYield).toContain("Events `#1..#56` and prior checkpoints `CP #1..#2`");

    const footerAuto = compileMechanicalFooter({
      db,
      threadId: "thr_4",
      stagedAtSeq: 52,
      idleSeq: 56,
      checkpointCount: 2,
      willAutoContinue: true,
      lastAssistantText: "Continuing automatically.",
      lastAssistantSeq: 56,
    });
    expect(footerAuto).not.toContain("Last reply shown to user");

    // 16 KiB instruction ceiling enforcement
    const oversized = buildConfiguredInstructions({
      includeContract: true,
      activeMemory: true,
      checkpointCount: 1,
      pinned: "P".repeat(2_000),
      brief: "B".repeat(18_000),
      mechanicalFooter: "F".repeat(2_000),
    });
    expect(Buffer.byteLength(oversized, "utf8")).toBeLessThanOrEqual(MAX_INSTRUCTIONS_BYTES);
  });

  it("truncates multi-byte emoji instructions within 16 KiB without splitting UTF-16 surrogate pairs", () => {
    const loneSurrogateRe =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

    for (const prefix of ["", "x", "xx", "xxx"]) {
      const res = buildConfiguredInstructions({
        includeContract: false,
        activeMemory: true,
        checkpointCount: 1,
        pinned: null,
        brief: `${prefix}${"🚀".repeat(5_000)}`,
        mechanicalFooter: null,
      });
      expect(Buffer.byteLength(res, "utf8")).toBeLessThanOrEqual(MAX_INSTRUCTIONS_BYTES);
      expect(loneSurrogateRe.test(res)).toBe(false);
    }
  });

  it("omits visibility:'agent-only' input parts from recall_entries", () => {
    const hiddenOnlyEvent = {
      id: "ev_hidden",
      threadId: "thr_vis",
      seq: 10,
      createdAt: 1_000,
      scope: { kind: "thread" },
      type: "client/turn/requested",
      data: {
        direction: "outbound",
        requestId: "req_hidden",
        initiator: "user",
        senderThreadId: null,
        source: "tell",
        target: { kind: "new-turn" },
        execution: {
          model: "gemini-4-carbon",
          permissionMode: "accept-edits",
          reasoningLevel: "high",
          serviceTier: "default",
          source: "client/turn/requested",
        },
        input: [
          {
            type: "text",
            text: "The user requested a FreeHand working-memory checkpoint now.",
            mentions: [],
            visibility: "agent-only",
          },
        ],
        request: { method: "turn/start", params: {} },
      },
    } as unknown as ThreadEventRow;

    expect(eventRowToRecallEntry(hiddenOnlyEvent)).toBeNull();

    const mixedEvent = {
      ...hiddenOnlyEvent,
      id: "ev_mixed",
      seq: 11,
      data: {
        ...(hiddenOnlyEvent as Extract<ThreadEventRow, { type: "client/turn/requested" }>).data,
        requestId: "req_mixed",
        input: [
          {
            type: "text",
            text: "Hidden system instruction",
            mentions: [],
            visibility: "agent-only",
          },
          {
            type: "text",
            text: "Visible user request",
            mentions: [],
          },
        ],
      },
    } as unknown as ThreadEventRow;

    const mixedEntry = eventRowToRecallEntry(mixedEvent);
    expect(mixedEntry).not.toBeNull();
    expect(mixedEntry?.kind).toBe("user");
    expect(mixedEntry?.body).toBe("Visible user request");
    expect(mixedEntry?.body).not.toContain("Hidden system instruction");

    indexThreadEvents(db, [hiddenOnlyEvent, mixedEvent]);
    expect(runRecallQuery(db, "thr_vis", "FreeHand working-memory")).toContain("No recall matches");
    expect(runRecallQuery(db, "thr_vis", "Visible user request")).toContain("#11");
  });

  it("prioritizes pre-clear archived matches ahead of current-session hits and labels current-session results", () => {
    // Reproduces the real-world pattern where a user quotes a phrase from before a checkpoint:
    // the short current-session user message has higher raw BM25 term density than the long
    // archived assistant reply, yet the archived reply must rank first.
    const filler = "background architecture discussion about OAuth token rotation and transport retries ".repeat(
      40,
    );
    insertRecallEntries(db, [
      {
        threadId: "thr_rank",
        seq: 120,
        createdAtMs: 1_000,
        kind: "assistant",
        toolName: null,
        touchedPaths: [],
        title: "Assistant reply",
        body: `${filler}Four daily actions trigger re-consent at the 1h mark.${filler}`,
      },
      {
        threadId: "thr_rank",
        seq: 125,
        createdAtMs: 1_500,
        kind: "diff",
        toolName: "fileChange",
        touchedPaths: ["src/oauth.go"],
        title: "File change: src/oauth.go",
        body: `${filler}+// RefreshTokenReuseInterval grace window\n${filler}`,
      },
      {
        threadId: "thr_rank",
        seq: 310,
        createdAtMs: 3_000,
        kind: "user",
        toolName: null,
        touchedPaths: [],
        title: "User message",
        body: "> Four daily actions trigger re-consent — are you sure?",
      },
      {
        threadId: "thr_rank",
        seq: 320,
        createdAtMs: 3_500,
        kind: "diff",
        toolName: "fileChange",
        touchedPaths: ["src/oauth.go"],
        title: "File change: src/oauth.go",
        body: "+RefreshTokenReuseInterval = 10",
      },
    ]);

    // Without a clear boundary (archiveCutoffSeq = 0), raw BM25 favors the shorter #310 over #120,
    // and no current-session labels appear.
    const noClear = runRecallQuery(db, "thr_rank", "Four daily actions trigger re-consent");
    expect(noClear).not.toContain("(current session)");
    expect(noClear.indexOf("#310 [user]")).toBeGreaterThan(-1);
    expect(noClear.indexOf("#120 [assistant]")).toBeGreaterThan(noClear.indexOf("#310 [user]"));

    // Explicit archiveCutoffSeq = 120 verifies exact boundary (seq === cutoff stays archived/unlabeled)
    // and ranks archived #120 before shorter current-session #310.
    const bm25 = runRecallQuery(db, "thr_rank", "Four daily actions trigger re-consent", 0, RECALL_MAX_CHARS, {
      archiveCutoffSeq: 120,
    });
    const idx120 = bm25.indexOf("#120 [assistant] Assistant reply\n");
    const idx310 = bm25.indexOf("#310 [user] User message (current session)");
    expect(idx120).toBeGreaterThan(-1);
    expect(idx310).toBeGreaterThan(idx120);

    // Offset paging cleanly steps across the archived -> current-session boundary.
    const bm25Page2 = runRecallQuery(
      db,
      "thr_rank",
      "Four daily actions trigger re-consent",
      1,
      RECALL_MAX_CHARS,
      { archiveCutoffSeq: 120 },
    );
    expect(bm25Page2).not.toContain("#120 [assistant]");
    expect(bm25Page2).toContain("#310 [user] User message (current session)");

    // mode:diff <terms> also ranks archived diff #125 ahead of denser current-session diff #320,
    // and bare mode:diff tags post-clear diffs with (current session).
    const diffRes = runRecallQuery(db, "thr_rank", "mode:diff RefreshTokenReuseInterval", 0, RECALL_MAX_CHARS, {
      archiveCutoffSeq: 200,
    });
    const idx125 = diffRes.indexOf("#125 [diff] File change: src/oauth.go\n");
    const idx320 = diffRes.indexOf("#320 [diff] File change: src/oauth.go (current session)");
    expect(idx125).toBeGreaterThan(-1);
    expect(idx320).toBeGreaterThan(idx125);

    const bareDiff = runRecallQuery(db, "thr_rank", "mode:diff", 0, RECALL_MAX_CHARS, {
      archiveCutoffSeq: 200,
    });
    expect(bareDiff).toContain("#320 [diff] File change: src/oauth.go (current session)");
    expect(bareDiff).toContain("#125 [diff] File change: src/oauth.go\n");

    // /regex/ preserves archived-first order and marks post-clear hits as (current session).
    const regexRes = runRecallQuery(db, "thr_rank", "/Four daily actions/", 0, RECALL_MAX_CHARS, {
      archiveCutoffSeq: 200,
    });
    expect(regexRes.indexOf("#120")).toBeGreaterThan(-1);
    expect(regexRes.indexOf("#310 [user] User message (current session)")).toBeGreaterThan(
      regexRes.indexOf("#120"),
    );

    // Automatic lookup from thread_state.applied_at_clear_seq when options is omitted,
    // and explicit { archiveCutoffSeq: 0 } overrides the DB cutoff.
    db.prepare(
      `INSERT INTO thread_state (thread_id, project_id, applied_at_clear_seq, updated_at_ms)
       VALUES (?, ?, ?, ?)`,
    ).run("thr_rank", "proj_1", 200, 4_000);
    const autoCutoff = runRecallQuery(db, "thr_rank", "Four daily actions trigger re-consent");
    expect(autoCutoff.indexOf("#120 [assistant]")).toBeGreaterThan(-1);
    expect(autoCutoff.indexOf("#310 [user] User message (current session)")).toBeGreaterThan(
      autoCutoff.indexOf("#120 [assistant]"),
    );
    const overrideZero = runRecallQuery(
      db,
      "thr_rank",
      "Four daily actions trigger re-consent",
      0,
      RECALL_MAX_CHARS,
      { archiveCutoffSeq: 0 },
    );
    expect(overrideZero).not.toContain("(current session)");
    expect(overrideZero.indexOf("#310 [user]")).toBeLessThan(overrideZero.indexOf("#120 [assistant]"));

    // Standing contract encodes the decision procedure without redundant small-window percentages
    // and distinguishes next_step vs wait-for-user replies.
    const contract = buildStandingContract("400k");
    expect(contract).toContain("target 400k tokens");
    expect(contract).not.toContain("85%");
    expect(contract).not.toContain("480k");
    expect(contract).toContain("Skip checkpointing if this thread is finishing a one-shot task");
    expect(contract).toContain("write your normal reply to the user");
    expect(contract).toContain("one-line status update");
    expect(contract).toContain("never call tools afterward");
  });
});
