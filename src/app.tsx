import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  Markdown,
  definePluginApp,
  experimental_THREAD_INFO_ROW_GROUPS,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_showErrorToast,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  experimental_useThread,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  appRpcContract,
  computeCachePercent,
  formatCompactTokens,
  type CheckpointSummary,
  type ThreadInspectorState,
} from "./contract.js";

type InspectorTab = "active" | "history";

function formatStatusDetails(state: ThreadInspectorState): string {
  if (state.isBlackholeRunning) {
    return "Paused (disable Blackhole)";
  }
  if (!state.enabled) {
    return "Disabled";
  }

  const parts: string[] = [];
  if (state.checkpointCount > 0) {
    parts.push(`CP #${state.checkpointCount}`);
  }
  if (state.lastUsedTokens > 0) {
    const used = formatCompactTokens(state.lastUsedTokens);
    const ceil = state.effectiveCeilingTokens
      ? formatCompactTokens(state.effectiveCeilingTokens)
      : null;
    parts.push(ceil ? `${used} / ${ceil}` : used);
    parts.push(
      `${computeCachePercent(state.lastCachedTokens, state.lastUsedTokens)}% cached`,
    );
  }
  if (state.pendingCheckpoint) {
    parts.push("Checkpoint staged");
  } else if (state.queuedWarmCheckpoint) {
    parts.push("Checkpoint queued");
  } else if (state.sessionToolsState === "unattached") {
    parts.push("Tools unattached");
  } else if (state.lastCheckpointError) {
    parts.push("Last checkpoint skipped");
  } else if (state.lastUsedTokens === 0 && state.checkpointCount === 0) {
    parts.push("Ready");
  }
  return parts.join(" · ");
}

function formatStatusLabel(state: ThreadInspectorState): string {
  const details = formatStatusDetails(state);
  return details ? `FreeHand · ${details}` : "FreeHand";
}

function formatTriggerLabel(kind: CheckpointSummary["triggerKind"]): string {
  switch (kind) {
    case "agent":
      return "Agent";
    case "user_warm":
      return "Manual";
    case "overflow_recovery":
      return "Overflow recovery";
  }
}

function formatShortTriggerLabel(
  kind: CheckpointSummary["triggerKind"],
): string {
  switch (kind) {
    case "agent":
      return "Agent";
    case "user_warm":
      return "Manual";
    case "overflow_recovery":
      return "Overflow";
  }
}

function formatTokenDelta(
  cp: CheckpointSummary,
  prev: CheckpointSummary | undefined,
): string {
  if (cp.tokensBefore === null) return "tokens n/a";
  const base = `${formatCompactTokens(cp.tokensBefore)} before clear`;
  if (!prev || prev.tokensBefore === null) return base;
  const delta = cp.tokensBefore - prev.tokensBefore;
  if (delta === 0) return base;
  const sign = delta > 0 ? "+" : "−";
  return `${base} (${sign}${formatCompactTokens(Math.abs(delta))} vs CP #${prev.cpNumber})`;
}

function formatCompactTokenDelta(
  cp: CheckpointSummary,
  prev: CheckpointSummary | undefined,
): string {
  if (cp.tokensBefore === null) return "n/a";
  const base = formatCompactTokens(cp.tokensBefore);
  if (!prev || prev.tokensBefore === null) return base;
  const delta = cp.tokensBefore - prev.tokensBefore;
  if (delta === 0) return base;
  const sign = delta > 0 ? "+" : "−";
  return `${base} (${sign}${formatCompactTokens(Math.abs(delta))})`;
}

function formatCheckpointTime(createdAtMs: number): string | null {
  if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) return null;
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(createdAtMs));
  } catch {
    return null;
  }
}

function useTriggerCheckpoint(threadId: string) {
  const mutation = experimental_useRpcMutation({
    contract: appRpcContract,
    method: "triggerCheckpoint",
  });

  async function trigger(recover: boolean) {
    try {
      const res = await mutation.mutate({ threadId, recover });
      toast.success(res.message);
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: recover
          ? "Failed to recover context overflow"
          : "Failed to start FreeHand checkpoint",
      });
    }
  }

  return {
    trigger,
    isPending: mutation.isPending,
  };
}

function FreehandInspectorDialog({
  open,
  onOpenChange,
  state,
  threadStatus,
  lastTriggerRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  state: ThreadInspectorState;
  threadStatus: string | null;
  lastTriggerRef: React.RefObject<HTMLElement | null>;
}) {
  const enabledId = useId();
  const tabBaseId = useId();
  const detailScrollRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Record<InspectorTab, HTMLButtonElement | null>>({
    active: null,
    history: null,
  });
  const cpButtonRefs = useRef<Record<number, HTMLButtonElement | null>>({});

  const [activeTab, setActiveTab] = useState<InspectorTab>("active");
  const [selectedCpNumber, setSelectedCpNumber] = useState<number | null>(null);
  const [confirmingForget, setConfirmingForget] = useState(false);

  const triggerCheckpoint = useTriggerCheckpoint(state.threadId);
  const forgetMemory = experimental_useRpcMutation({
    contract: appRpcContract,
    method: "forgetWorkingMemory",
  });
  const setEnabled = experimental_useRpcMutation({
    contract: appRpcContract,
    method: "setThreadEnabled",
  });

  const hasHistory = state.checkpoints.length > 0;
  const orderedCheckpoints = useMemo(
    () =>
      [...state.checkpoints].reverse().map((cp, reversedIdx, arr) => {
        const chronologicalPrev = arr[reversedIdx + 1];
        return { cp, prev: chronologicalPrev };
      }),
    [state.checkpoints],
  );

  const newestCpNumber = orderedCheckpoints[0]?.cp.cpNumber ?? null;
  const resolvedTab: InspectorTab =
    activeTab === "history" && hasHistory ? "history" : "active";
  const resolvedSelected =
    orderedCheckpoints.find((item) => item.cp.cpNumber === selectedCpNumber) ??
    orderedCheckpoints[0] ??
    null;

  const isConfirmingForget = confirmingForget && state.activeMemory;
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setConfirmingForget(false);
      setActiveTab(!state.activeMemory && hasHistory ? "history" : "active");
      setSelectedCpNumber(newestCpNumber);
    }
    wasOpenRef.current = open;
  }, [open, state.activeMemory, hasHistory, newestCpNumber]);

  useEffect(() => {
    if (!state.activeMemory) {
      setConfirmingForget(false);
    }
  }, [state.activeMemory]);

  useEffect(() => {
    if (resolvedTab !== "history") return;
    const scroller = detailScrollRef.current;
    if (scroller) {
      scroller.scrollTop = 0;
    }
  }, [resolvedSelected?.cp.cpNumber, resolvedTab]);

  const isBusyTurn = threadStatus === "active" || threadStatus === "starting";
  const canWarmCheckpoint =
    !state.isBlackholeRunning &&
    state.enabled &&
    !state.pendingCheckpoint &&
    !state.queuedWarmCheckpoint &&
    (threadStatus === "idle" || isBusyTurn);
  const canRecover = !state.isBlackholeRunning && state.canRecoverOverflow;
  const checkpointDisabledHint =
    !canRecover &&
    !canWarmCheckpoint &&
    !state.isBlackholeRunning &&
    state.enabled &&
    !state.pendingCheckpoint &&
    !state.queuedWarmCheckpoint
      ? threadStatus === "pending"
        ? "Start thread first"
        : threadStatus === "stopping"
          ? "Waiting for thread to stop"
          : threadStatus === "error"
            ? "Resolve failed turn first"
            : null
      : null;
  const warmCheckpointLabel = triggerCheckpoint.isPending
    ? isBusyTurn
      ? "Queueing…"
      : "Starting…"
    : state.pendingCheckpoint
      ? "Checkpoint staged"
      : state.queuedWarmCheckpoint
        ? "Checkpoint queued"
        : isBusyTurn
          ? "Queue checkpoint"
          : "Checkpoint now";

  async function handleForget() {
    try {
      await forgetMemory.mutate({ threadId: state.threadId });
      setConfirmingForget(false);
      toast.success("Working memory cleared (archive preserved)");
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to forget working memory",
      });
    }
  }

  async function handleEnabledChange(checked: boolean | "indeterminate") {
    const next = checked === true;
    try {
      await setEnabled.mutate({ threadId: state.threadId, enabled: next });
      toast.success(
        next
          ? "FreeHand enabled for this thread"
          : "FreeHand disabled for this thread",
      );
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to update FreeHand setting",
      });
    }
  }

  function handleTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (!hasHistory) return;
    if (
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      event.preventDefault();
      const nextTab: InspectorTab =
        event.key === "Home"
          ? "active"
          : event.key === "End"
            ? "history"
            : resolvedTab === "active"
              ? "history"
              : "active";
      setActiveTab(nextTab);
      tabRefs.current[nextTab]?.focus();
    }
  }

  function handleCheckpointKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = Math.min(orderedCheckpoints.length - 1, index + 1);
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex = Math.max(0, index - 1);
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = orderedCheckpoints.length - 1;
    }
    if (nextIndex === null || nextIndex === index) return;
    event.preventDefault();
    const target = orderedCheckpoints[nextIndex];
    if (!target) return;
    setSelectedCpNumber(target.cp.cpNumber);
    const btn = cpButtonRefs.current[target.cp.cpNumber];
    btn?.focus();
    btn?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  const hasNotices =
    state.isBlackholeRunning ||
    (!state.isBlackholeRunning &&
      state.enabled &&
      state.sessionToolsState === "unattached") ||
    (!state.isBlackholeRunning &&
      !state.pendingCheckpoint &&
      !state.queuedWarmCheckpoint &&
      Boolean(state.lastCheckpointError));

  const selectedTime = resolvedSelected
    ? formatCheckpointTime(resolvedSelected.cp.createdAtMs)
    : null;

  const hasContent = hasHistory || state.activeMemory;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={`flex max-w-3xl flex-col gap-0 overflow-hidden p-0 ${
          hasContent
            ? "h-[min(82dvh,680px)] max-md:h-[78dvh]"
            : "max-h-[82dvh]"
        }`}
        onEscapeKeyDown={(event) => {
          if (isConfirmingForget) {
            event.preventDefault();
            setConfirmingForget(false);
          }
        }}
        onCloseAutoFocus={(event) => {
          const el = lastTriggerRef.current;
          if (el && el.isConnected) {
            event.preventDefault();
            el.focus();
          }
        }}
      >
        <div className="shrink-0 border-b border-border px-5 pt-5 max-md:px-4 max-md:pt-2">
          <DialogHeader className="pr-10">
            <DialogTitle>FreeHand working memory</DialogTitle>
            <DialogDescription className="text-xs tabular-nums">
              {formatStatusDetails(state)}
            </DialogDescription>
          </DialogHeader>

          <div className="mt-3.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pb-3">
            <div className="flex flex-wrap items-center gap-2.5">
              {canRecover ? (
                <Button
                  size="sm"
                  variant="default"
                  className="relative before:absolute before:-inset-y-1.5 before:inset-x-0"
                  disabled={triggerCheckpoint.isPending}
                  onClick={() => void triggerCheckpoint.trigger(true)}
                >
                  {triggerCheckpoint.isPending
                    ? "Recovering…"
                    : "Recover context"}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="default"
                  className="relative before:absolute before:-inset-y-1.5 before:inset-x-0"
                  disabled={!canWarmCheckpoint || triggerCheckpoint.isPending}
                  onClick={() => void triggerCheckpoint.trigger(false)}
                >
                  {warmCheckpointLabel}
                </Button>
              )}
              {checkpointDisabledHint ? (
                <span className="text-xs text-muted-foreground">
                  {checkpointDisabledHint}
                </span>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {state.activeMemory ? (
                isConfirmingForget ? (
                  <div
                    role="group"
                    aria-label="Confirm forgetting working memory"
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    <span className="text-xs text-muted-foreground">
                      Forget active memory?
                    </span>
                    <Button
                      size="sm"
                      variant="destructive"
                      className="relative before:absolute before:-inset-y-1.5 before:inset-x-0"
                      disabled={forgetMemory.isPending}
                      onClick={() => void handleForget()}
                    >
                      {forgetMemory.isPending ? "Clearing…" : "Confirm"}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="relative before:absolute before:-inset-y-1.5 before:inset-x-0"
                      disabled={forgetMemory.isPending}
                      onClick={() => setConfirmingForget(false)}
                    >
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="relative text-muted-foreground hover:text-destructive before:absolute before:-inset-y-1.5 before:inset-x-0"
                    disabled={forgetMemory.isPending}
                    onClick={() => setConfirmingForget(true)}
                  >
                    Forget memory
                  </Button>
                )
              ) : null}

              {state.activeMemory ? (
                <span aria-hidden="true" className="h-4 w-px bg-border" />
              ) : null}

              <label
                htmlFor={enabledId}
                className="inline-flex min-h-9 max-md:pointer-coarse:min-h-11 cursor-pointer select-none touch-manipulation items-center gap-2 px-1.5 py-1.5 text-xs text-muted-foreground transition-colors duration-150 hover:duration-0 hover:text-foreground motion-reduce:transition-none"
              >
                <Checkbox
                  id={enabledId}
                  checked={state.enabled}
                  disabled={setEnabled.isPending}
                  onCheckedChange={(checked) =>
                    void handleEnabledChange(checked)
                  }
                />
                <span>Enabled</span>
              </label>
            </div>
          </div>

          {hasNotices ? (
            <div className="flex flex-col gap-2 pb-3">
              {state.isBlackholeRunning ? (
                <div
                  role="status"
                  className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
                >
                  FreeHand is paused because{" "}
                  <strong className="font-medium text-foreground">
                    Blackhole
                  </strong>{" "}
                  is enabled. Disable Blackhole in Installed Plugins to activate
                  FreeHand.
                </div>
              ) : null}

              {!state.isBlackholeRunning &&
              state.enabled &&
              state.sessionToolsState === "unattached" ? (
                <div
                  role="status"
                  className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
                >
                  <strong className="font-medium text-foreground">
                    Tools not attached to this live session.
                  </strong>{" "}
                  This thread started while FreeHand was off or reloading. Stop
                  and resume the thread (or clear context) so the agent receives{" "}
                  <code className="font-mono text-foreground">
                    freehand_checkpoint
                  </code>{" "}
                  and{" "}
                  <code className="font-mono text-foreground">
                    freehand_recall
                  </code>
                  .
                </div>
              ) : null}

              {!state.isBlackholeRunning &&
              !state.pendingCheckpoint &&
              !state.queuedWarmCheckpoint &&
              state.lastCheckpointError ? (
                <div
                  role="status"
                  className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
                >
                  <strong className="font-medium text-foreground">
                    Last checkpoint skipped:
                  </strong>{" "}
                  {state.lastCheckpointError}
                </div>
              ) : null}
            </div>
          ) : null}

          {hasHistory ? (
            <div
              role="tablist"
              aria-label="Working memory views"
              className="-mb-px flex items-center gap-5"
            >
              <button
                id={`${tabBaseId}-tab-active`}
                ref={(node) => {
                  tabRefs.current.active = node;
                }}
                type="button"
                role="tab"
                aria-selected={resolvedTab === "active"}
                aria-controls={`${tabBaseId}-panel-active`}
                tabIndex={resolvedTab === "active" ? 0 : -1}
                onClick={() => setActiveTab("active")}
                onKeyDown={handleTabKeyDown}
                className={`relative inline-flex min-h-9 max-md:pointer-coarse:min-h-11 cursor-pointer touch-manipulation items-center gap-1.5 pb-2.5 pt-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring motion-reduce:transition-none ${
                  resolvedTab === "active"
                    ? "text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>Active memory</span>
              </button>

              <button
                id={`${tabBaseId}-tab-history`}
                ref={(node) => {
                  tabRefs.current.history = node;
                }}
                type="button"
                role="tab"
                aria-selected={resolvedTab === "history"}
                aria-controls={`${tabBaseId}-panel-history`}
                tabIndex={resolvedTab === "history" ? 0 : -1}
                onClick={() => setActiveTab("history")}
                onKeyDown={handleTabKeyDown}
                className={`relative inline-flex min-h-9 max-md:pointer-coarse:min-h-11 cursor-pointer touch-manipulation items-center gap-1.5 pb-2.5 pt-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring motion-reduce:transition-none ${
                  resolvedTab === "history"
                    ? "text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>History</span>
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] leading-none tabular-nums text-muted-foreground">
                  {state.checkpoints.length}
                </span>
              </button>
            </div>
          ) : null}
        </div>

        {resolvedTab === "active" ? (
          <div
            id={`${tabBaseId}-panel-active`}
            role={hasHistory ? "tabpanel" : undefined}
            aria-labelledby={hasHistory ? `${tabBaseId}-tab-active` : undefined}
            className="min-h-0 flex-1 overflow-y-auto px-5 py-4 max-md:px-4"
          >
            {state.activeMemory ? (
              <div className="divide-y divide-border">
                {state.pinned ? (
                  <section className="py-4 first:pt-0 last:pb-0">
                    <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">
                      Pinned goal &amp; constraints
                    </h4>
                    <div className="max-w-[65ch] text-xs leading-relaxed">
                      <Markdown content={state.pinned} />
                    </div>
                  </section>
                ) : null}

                {state.brief ? (
                  <section className="py-4 first:pt-0 last:pb-0">
                    <h4 className="mb-1.5 text-xs font-medium tabular-nums text-muted-foreground">
                      Active working brief (CP #{state.checkpointCount})
                    </h4>
                    <div className="max-w-[65ch] text-xs leading-relaxed">
                      <Markdown content={state.brief} />
                    </div>
                  </section>
                ) : null}

                {state.mechanicalFooter ? (
                  <section className="py-4 first:pt-0 last:pb-0">
                    <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">
                      Mechanical ground truth
                    </h4>
                    <div className="max-w-[65ch] text-xs leading-relaxed text-muted-foreground">
                      <Markdown content={state.mechanicalFooter} />
                    </div>
                  </section>
                ) : null}
              </div>
            ) : (
              <div className="py-6">
                <p className="text-xs font-medium text-foreground">
                  No active working memory
                </p>
                <p className="mt-1.5 max-w-[65ch] text-xs leading-relaxed text-muted-foreground">
                  The agent can call{" "}
                  <code className="font-mono text-foreground">
                    freehand_checkpoint
                  </code>{" "}
                  at a phase boundary, or use{" "}
                  <strong className="font-medium text-foreground">
                    Checkpoint now
                  </strong>{" "}
                  (or{" "}
                  <strong className="font-medium text-foreground">
                    Queue checkpoint
                  </strong>{" "}
                  during a turn) whenever you want a clean slate.
                </p>
              </div>
            )}
          </div>
        ) : (
          <div
            id={`${tabBaseId}-panel-history`}
            role="tabpanel"
            aria-labelledby={`${tabBaseId}-tab-history`}
            className="flex min-h-0 flex-1 flex-col overflow-hidden sm:flex-row"
          >
            <nav
              aria-label="Checkpoints"
              className="flex shrink-0 flex-row gap-1 overflow-x-auto border-b border-border bg-muted/20 p-2 max-sm:px-4 sm:w-56 sm:flex-col sm:overflow-x-hidden sm:overflow-y-auto sm:border-r sm:border-b-0"
            >
              {orderedCheckpoints.map(({ cp, prev }, index) => {
                const isSelected =
                  resolvedSelected?.cp.cpNumber === cp.cpNumber;
                const cpTime = formatCheckpointTime(cp.createdAtMs);
                return (
                  <button
                    key={cp.cpNumber}
                    ref={(node) => {
                      cpButtonRefs.current[cp.cpNumber] = node;
                    }}
                    type="button"
                    tabIndex={isSelected ? 0 : -1}
                    aria-current={isSelected ? "true" : undefined}
                    onClick={() => setSelectedCpNumber(cp.cpNumber)}
                    onKeyDown={(event) => handleCheckpointKeyDown(event, index)}
                    className={`flex shrink-0 cursor-pointer touch-manipulation flex-col gap-0.5 rounded-md px-2.5 py-2 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring motion-reduce:transition-none max-sm:min-h-11 max-sm:justify-center sm:w-full ${
                      isSelected
                        ? "bg-muted text-foreground"
                        : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                    }`}
                  >
                    <span className="flex items-center justify-between gap-2 text-xs font-medium tabular-nums">
                      <span
                        className={
                          isSelected ? "text-foreground" : "text-foreground/85"
                        }
                      >
                        CP #{cp.cpNumber}
                      </span>
                      <span className="text-[11px] font-normal text-muted-foreground">
                        {formatShortTriggerLabel(cp.triggerKind)}
                      </span>
                    </span>
                    <span className="truncate text-[11px] tabular-nums text-muted-foreground">
                      {formatCompactTokenDelta(cp, prev)}
                      <span className="hidden sm:inline">
                        {" "}
                        · #{cp.clearSeq}
                      </span>
                    </span>
                    {cpTime ? (
                      <span className="hidden truncate text-[11px] tabular-nums text-muted-foreground sm:block">
                        {cpTime}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </nav>

            <div
              ref={detailScrollRef}
              className="min-w-0 flex-1 overflow-y-auto px-5 py-4 max-md:px-4"
            >
              {resolvedSelected ? (
                <div className="flex flex-col">
                  <div className="border-b border-border pb-3">
                    <div className="text-xs font-medium tabular-nums text-foreground">
                      CP #{resolvedSelected.cp.cpNumber} ·{" "}
                      {formatTriggerLabel(resolvedSelected.cp.triggerKind)}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
                      <span>
                        {formatTokenDelta(
                          resolvedSelected.cp,
                          resolvedSelected.prev,
                        )}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>clear #{resolvedSelected.cp.clearSeq}</span>
                      {selectedTime ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{selectedTime}</span>
                        </>
                      ) : null}
                    </div>
                  </div>

                  <div className="divide-y divide-border">
                    {resolvedSelected.cp.pinned ? (
                      <section className="py-4 last:pb-0">
                        <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">
                          Pinned goal &amp; constraints
                        </h4>
                        <div className="max-w-[65ch] text-xs leading-relaxed">
                          <Markdown content={resolvedSelected.cp.pinned} />
                        </div>
                      </section>
                    ) : null}

                    <section className="py-4 last:pb-0">
                      <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">
                        Working brief
                      </h4>
                      <div className="max-w-[65ch] text-xs leading-relaxed">
                        <Markdown content={resolvedSelected.cp.brief} />
                      </div>
                    </section>

                    {resolvedSelected.cp.nextStep ? (
                      <section className="py-4 last:pb-0">
                        <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">
                          Next step
                        </h4>
                        <div className="max-w-[65ch] text-xs leading-relaxed">
                          <Markdown content={resolvedSelected.cp.nextStep} />
                        </div>
                      </section>
                    ) : null}

                    {resolvedSelected.cp.mechanicalFooter ? (
                      <section className="py-4 last:pb-0">
                        <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">
                          Mechanical ground truth
                        </h4>
                        <div className="max-w-[65ch] text-xs leading-relaxed text-muted-foreground">
                          <Markdown
                            content={resolvedSelected.cp.mechanicalFooter}
                          />
                        </div>
                      </section>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function FreehandCardRow({ threadId }: ExperimentalThreadContextCardProps) {
  const [open, setOpen] = useState(false);
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const { thread } = experimental_useThread(threadId);
  const query = experimental_useRpcQuery({
    contract: appRpcContract,
    method: "getThreadState",
    input: { threadId },
  });
  const triggerCheckpoint = useTriggerCheckpoint(threadId);

  const state = query.data;
  if (!state) return null;

  const threadStatus = thread?.status ?? null;
  const isBusyTurn = threadStatus === "active" || threadStatus === "starting";
  const showRecover = !state.isBlackholeRunning && state.canRecoverOverflow;
  const showCheckpoint =
    !state.isBlackholeRunning &&
    !showRecover &&
    state.enabled &&
    !state.pendingCheckpoint &&
    !state.queuedWarmCheckpoint &&
    (threadStatus === "idle" || isBusyTurn);

  const actionControl = showRecover ? (
    <Button
      size="sm"
      variant="outline"
      aria-label="Recover context overflow"
      className="relative h-6 px-2 text-xs before:absolute before:-inset-y-2.5 before:-inset-x-1"
      disabled={triggerCheckpoint.isPending}
      onClick={() => void triggerCheckpoint.trigger(true)}
    >
      {triggerCheckpoint.isPending ? "Recovering…" : "Recover"}
    </Button>
  ) : showCheckpoint ? (
    <Button
      size="sm"
      variant="outline"
      aria-label={
        isBusyTurn ? "Checkpoint after current turn" : "Checkpoint now"
      }
      className="relative h-6 px-2 text-xs before:absolute before:-inset-y-2.5 before:-inset-x-1"
      disabled={triggerCheckpoint.isPending}
      onClick={() => void triggerCheckpoint.trigger(false)}
    >
      {triggerCheckpoint.isPending
        ? isBusyTurn
          ? "Queueing…"
          : "Starting…"
        : "Checkpoint"}
    </Button>
  ) : undefined;

  const rowLabel =
    state.enabled && !state.isBlackholeRunning && state.checkpointCount > 0 ? (
      <span className="tabular-nums">
        FreeHand · CP #{state.checkpointCount}
      </span>
    ) : (
      "FreeHand"
    );

  const trailingText = state.isBlackholeRunning
    ? "Paused"
    : !state.enabled
      ? "Off"
      : state.lastUsedTokens > 0
        ? state.effectiveCeilingTokens
          ? `${formatCompactTokens(state.lastUsedTokens)} / ${formatCompactTokens(state.effectiveCeilingTokens)}`
          : formatCompactTokens(state.lastUsedTokens)
        : state.pendingCheckpoint
          ? "Staged"
          : state.queuedWarmCheckpoint
            ? "Queued"
            : state.sessionToolsState === "unattached"
              ? "Unattached"
              : state.checkpointCount === 0
                ? "Ready"
                : undefined;

  return (
    <>
      <ThreadContextCardRow
        icon="Gauge"
        label={rowLabel}
        trailing={
          trailingText ? (
            <span className="tabular-nums">{trailingText}</span>
          ) : undefined
        }
        action={actionControl}
        title={formatStatusLabel(state)}
        onClick={() => {
          lastTriggerRef.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
          setOpen(true);
        }}
      />

      <FreehandInspectorDialog
        open={open}
        onOpenChange={setOpen}
        state={state}
        threadStatus={threadStatus}
        lastTriggerRef={lastTriggerRef}
      />
    </>
  );
}

function FreehandBannerSummary({
  threadId,
}: ExperimentalThreadContextSegmentProps) {
  const [open, setOpen] = useState(false);
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const { thread } = experimental_useThread(threadId);
  const query = experimental_useRpcQuery({
    contract: appRpcContract,
    method: "getThreadState",
    input: { threadId },
  });
  const state = query.data;
  if (!state) return null;

  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          lastTriggerRef.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
          setOpen(true);
        }}
        className="relative inline-flex min-w-0 max-w-full cursor-pointer touch-manipulation items-center gap-1.5 rounded-sm text-xs text-muted-foreground transition-[color,transform] duration-150 ease-out hover:text-foreground active:scale-[0.96] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring motion-reduce:transition-none motion-reduce:active:scale-100 before:absolute before:-inset-y-3.5 before:-inset-x-1.5"
      >
        <span className="truncate tabular-nums">
          {formatStatusLabel(state)}
        </span>
      </button>

      <FreehandInspectorDialog
        open={open}
        onOpenChange={setOpen}
        state={state}
        threadStatus={thread?.status ?? null}
        lastTriggerRef={lastTriggerRef}
      />
    </>
  );
}

function FreehandBannerAction({
  threadId,
}: ExperimentalThreadContextSegmentProps) {
  const { thread } = experimental_useThread(threadId);
  const query = experimental_useRpcQuery({
    contract: appRpcContract,
    method: "getThreadState",
    input: { threadId },
  });
  const triggerCheckpoint = useTriggerCheckpoint(threadId);

  const state = query.data;
  if (!state || state.isBlackholeRunning) return null;

  const threadStatus = thread?.status ?? null;
  const isBusyTurn = threadStatus === "active" || threadStatus === "starting";
  const showRecover = state.canRecoverOverflow;
  const showCheckpoint =
    !showRecover &&
    state.enabled &&
    !state.pendingCheckpoint &&
    !state.queuedWarmCheckpoint &&
    (threadStatus === "idle" || isBusyTurn);
  if (!showRecover && !showCheckpoint) return null;

  return (
    <Button
      size="sm"
      variant="outline"
      aria-label={
        showRecover
          ? "Recover context overflow"
          : isBusyTurn
            ? "Checkpoint after current turn"
            : "Checkpoint now"
      }
      className="relative h-6 px-2 text-xs before:absolute before:-inset-y-2.5 before:-inset-x-1"
      disabled={triggerCheckpoint.isPending}
      onClick={() => void triggerCheckpoint.trigger(showRecover)}
    >
      {triggerCheckpoint.isPending
        ? showRecover
          ? "Recovering…"
          : isBusyTurn
            ? "Queueing…"
            : "Starting…"
        : showRecover
          ? "Recover"
          : "Checkpoint"}
    </Button>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadContextItem({
    id: "working-memory",
    title: "FreeHand",
    group: experimental_THREAD_INFO_ROW_GROUPS.environment,
    order: 35,
    banner: {
      summary: FreehandBannerSummary,
      action: FreehandBannerAction,
    },
    card: {
      row: FreehandCardRow,
    },
  });
});
