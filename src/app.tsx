import { useEffect, useId, useRef, useState } from "react";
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
import { Icon } from "@/components/ui/icon";
import {
  appRpcContract,
  computeCachePercent,
  formatCompactTokens,
  type CheckpointSummary,
  type ThreadInspectorState,
} from "./contract.js";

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

function formatTokenDelta(
  cp: CheckpointSummary,
  prev: CheckpointSummary | undefined,
): string {
  if (cp.tokensBefore === null) return "tokens n/a";
  const base = `${formatCompactTokens(cp.tokensBefore)} before clear`;
  if (!prev || prev.tokensBefore === null) return base;
  const delta = cp.tokensBefore - prev.tokensBefore;
  if (delta === 0) return base;
  const sign = delta > 0 ? "+" : "-";
  return `${base} (${sign}${formatCompactTokens(Math.abs(delta))} vs CP #${prev.cpNumber})`;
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

function WorkingMemoryInspectorBody({
  state,
  threadStatus,
}: {
  state: ThreadInspectorState;
  threadStatus: string | null;
}) {
  const enabledId = useId();
  const historyId = useId();
  const [expandedCps, setExpandedCps] = useState<Record<number, boolean>>({});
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

  const isConfirmingForget = confirmingForget && state.activeMemory;

  useEffect(() => {
    if (!state.activeMemory) {
      setConfirmingForget(false);
    }
  }, [state.activeMemory]);

  useEffect(() => {
    if (!isConfirmingForget) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setConfirmingForget(false);
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isConfirmingForget]);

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

  function toggleCp(cpNumber: number) {
    setExpandedCps((prev) => ({ ...prev, [cpNumber]: !prev[cpNumber] }));
  }

  return (
    <div className="flex flex-col text-sm text-foreground">
      {state.isBlackholeRunning ? (
        <div className="mb-3 rounded-sm border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
          FreeHand is paused because{" "}
          <strong className="font-medium text-foreground">Blackhole</strong> is
          enabled. Disable Blackhole in Installed Plugins to activate FreeHand.
        </div>
      ) : null}

      {!state.isBlackholeRunning &&
      state.enabled &&
      state.sessionToolsState === "unattached" ? (
        <div
          role="status"
          className="mb-3 rounded-sm border border-border bg-muted/50 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
        >
          <strong className="font-medium text-foreground">
            Tools not attached to this live session.
          </strong>{" "}
          This thread started while FreeHand was off or reloading. Stop and
          resume the thread (or clear context) so the agent receives{" "}
          <code className="font-mono text-foreground">freehand_checkpoint</code>{" "}
          and{" "}
          <code className="font-mono text-foreground">freehand_recall</code>.
        </div>
      ) : null}

      {!state.isBlackholeRunning &&
      !state.pendingCheckpoint &&
      !state.queuedWarmCheckpoint &&
      state.lastCheckpointError ? (
        <div
          role="status"
          className="mb-3 rounded-sm border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
        >
          <strong className="font-medium text-foreground">
            Last checkpoint skipped:
          </strong>{" "}
          {state.lastCheckpointError}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pb-3">
        <div className="flex flex-wrap items-center gap-2.5">
          {canRecover ? (
            <Button
              size="sm"
              variant="default"
              className="relative before:absolute before:-inset-y-1.5 before:inset-x-0"
              disabled={triggerCheckpoint.isPending}
              onClick={() => void triggerCheckpoint.trigger(true)}
            >
              {triggerCheckpoint.isPending ? "Recovering…" : "Recover context"}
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
              onCheckedChange={(checked) => void handleEnabledChange(checked)}
            />
            <span>Enabled</span>
          </label>
        </div>
      </div>

      {state.activeMemory ? (
        <div className="divide-y divide-border border-t border-border">
          {state.pinned ? (
            <section className="py-3">
              <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">
                Pinned goal &amp; constraints
              </h4>
              <div className="max-w-[65ch] text-xs leading-relaxed">
                <Markdown content={state.pinned} />
              </div>
            </section>
          ) : null}

          {state.brief ? (
            <section className="py-3">
              <h4 className="mb-1.5 text-xs font-medium tabular-nums text-muted-foreground">
                Active working brief (CP #{state.checkpointCount})
              </h4>
              <div className="max-w-[65ch] text-xs leading-relaxed">
                <Markdown content={state.brief} />
              </div>
            </section>
          ) : null}

          {state.mechanicalFooter ? (
            <section className="py-3">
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
        <div className="border-t border-border py-4">
          <p className="text-xs font-medium text-foreground">
            No active working memory
          </p>
          <p className="mt-1 max-w-[65ch] text-xs leading-relaxed text-muted-foreground">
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

      {state.checkpoints.length > 0 ? (
        <section className="border-t border-border pt-3">
          <h4 className="mb-2 text-xs font-medium tabular-nums text-muted-foreground">
            Checkpoint history ({state.checkpoints.length})
          </h4>
          <div className="divide-y divide-border overflow-hidden rounded-sm border border-border">
            {state.checkpoints.map((cp, index) => {
              const isOpen = Boolean(expandedCps[cp.cpNumber]);
              const prev = index > 0 ? state.checkpoints[index - 1] : undefined;
              const panelId = `${historyId}-cp-${cp.cpNumber}`;
              return (
                <div key={cp.cpNumber}>
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    aria-controls={panelId}
                    onClick={() => toggleCp(cp.cpNumber)}
                    className="flex min-h-10 max-md:pointer-coarse:min-h-11 w-full cursor-pointer touch-manipulation items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors duration-150 hover:duration-0 hover:bg-muted/40 active:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 font-medium tabular-nums text-foreground">
                      <Icon
                        name="ChevronRight"
                        aria-hidden="true"
                        className={`size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none ${isOpen ? "rotate-90" : ""}`}
                      />
                      <span className="truncate">
                        CP #{cp.cpNumber} · {formatTriggerLabel(cp.triggerKind)}
                      </span>
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {formatTokenDelta(cp, prev)} · clear #{cp.clearSeq}
                    </span>
                  </button>
                  {isOpen ? (
                    <div
                      id={panelId}
                      className="flex flex-col gap-2.5 border-t border-border bg-muted/20 px-3 py-2.5 text-xs"
                    >
                      {cp.pinned ? (
                        <div className="max-w-[65ch] leading-relaxed">
                          <div className="mb-1 font-medium text-muted-foreground">
                            Pinned
                          </div>
                          <Markdown content={cp.pinned} />
                        </div>
                      ) : null}
                      <div className="max-w-[65ch] leading-relaxed">
                        <div className="mb-1 font-medium text-muted-foreground">
                          Brief
                        </div>
                        <Markdown content={cp.brief} />
                      </div>
                      <div className="max-w-[65ch] leading-relaxed">
                        <div className="mb-1 font-medium text-muted-foreground">
                          Mechanical footer
                        </div>
                        <Markdown content={cp.mechanicalFooter} />
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}
    </div>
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
        isBusyTurn
          ? "Checkpoint after current turn"
          : "Checkpoint now"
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

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="max-h-[80dvh] max-w-2xl overflow-y-auto"
          onCloseAutoFocus={(event) => {
            const el = lastTriggerRef.current;
            if (el && el.isConnected) {
              event.preventDefault();
              el.focus();
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>FreeHand working memory</DialogTitle>
            <DialogDescription className="tabular-nums">
              {formatStatusDetails(state)}
            </DialogDescription>
          </DialogHeader>
          <WorkingMemoryInspectorBody
            state={state}
            threadStatus={threadStatus}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

function FreehandBannerSummary({
  threadId,
  isExpanded,
  onToggle,
  toggleRef,
}: ExperimentalThreadContextSegmentProps) {
  const query = experimental_useRpcQuery({
    contract: appRpcContract,
    method: "getThreadState",
    input: { threadId },
  });
  const state = query.data;
  if (!state) return null;

  return (
    <button
      ref={toggleRef}
      type="button"
      aria-expanded={isExpanded}
      onClick={onToggle}
      className="relative inline-flex min-w-0 max-w-full cursor-pointer touch-manipulation items-center gap-1.5 rounded-sm text-xs text-muted-foreground transition-[color,transform] duration-150 ease-out hover:text-foreground active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring motion-reduce:transition-none motion-reduce:active:scale-100 before:absolute before:-inset-y-3.5 before:-inset-x-1.5"
    >
      <span className="truncate tabular-nums">{formatStatusLabel(state)}</span>
    </button>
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

function FreehandBannerDetails({
  threadId,
  isExpanded,
  onToggle,
  collapseRef,
}: ExperimentalThreadContextSegmentProps) {
  const { thread } = experimental_useThread(threadId);
  const query = experimental_useRpcQuery({
    contract: appRpcContract,
    method: "getThreadState",
    input: { threadId },
  });

  if (!isExpanded || !query.data) return null;

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          FreeHand working memory
        </span>
        <button
          ref={collapseRef}
          type="button"
          onClick={onToggle}
          className="relative cursor-pointer touch-manipulation rounded-sm px-1.5 py-0.5 text-xs text-muted-foreground transition-[color,transform] duration-150 ease-out hover:text-foreground active:scale-[0.97] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring motion-reduce:transition-none motion-reduce:active:scale-100 before:absolute before:-inset-y-3 before:-inset-x-2"
        >
          Hide
        </button>
      </div>
      <WorkingMemoryInspectorBody
        state={query.data}
        threadStatus={thread?.status ?? null}
      />
    </div>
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
      details: FreehandBannerDetails,
    },
    card: {
      row: FreehandCardRow,
    },
  });
});
