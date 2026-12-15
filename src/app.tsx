import { useId, useState } from "react";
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
  formatCompactTokens,
  type CheckpointSummary,
  type ThreadInspectorState,
} from "./contract.js";

function computeCachePercent(state: ThreadInspectorState): number {
  if (state.lastUsedTokens <= 0) return 0;
  return Math.min(
    100,
    Math.max(0, Math.round((state.lastCachedTokens / state.lastUsedTokens) * 100)),
  );
}

function formatStatusLabel(state: ThreadInspectorState): string {
  if (state.isBlackholeRunning) {
    return "FreeHand · Paused (disable Blackhole)";
  }
  if (!state.enabled) {
    return "FreeHand · Disabled";
  }

  const parts: string[] = ["FreeHand"];
  if (state.checkpointCount > 0) {
    parts.push(`CP #${state.checkpointCount}`);
  }
  if (state.lastUsedTokens > 0) {
    const used = formatCompactTokens(state.lastUsedTokens);
    const ceil = state.effectiveCeilingTokens
      ? formatCompactTokens(state.effectiveCeilingTokens)
      : null;
    parts.push(ceil ? `${used} / ${ceil}` : used);
    parts.push(`${computeCachePercent(state)}% cached`);
  } else if (state.pendingCheckpoint) {
    parts.push("Checkpoint staged");
  } else if (state.checkpointCount === 0) {
    parts.push("Ready");
  }
  return parts.join(" · ");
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

function WorkingMemoryInspectorBody({
  state,
  threadStatus,
}: {
  state: ThreadInspectorState;
  threadStatus: string | null;
}) {
  const enabledId = useId();
  const [expandedCps, setExpandedCps] = useState<Record<number, boolean>>({});

  const triggerCheckpoint = experimental_useRpcMutation({
    contract: appRpcContract,
    method: "triggerCheckpoint",
  });
  const forgetMemory = experimental_useRpcMutation({
    contract: appRpcContract,
    method: "forgetWorkingMemory",
  });
  const setEnabled = experimental_useRpcMutation({
    contract: appRpcContract,
    method: "setThreadEnabled",
  });

  const canWarmCheckpoint =
    !state.isBlackholeRunning && state.enabled && threadStatus === "idle";
  const canRecover = !state.isBlackholeRunning && state.canRecoverOverflow;

  async function handleCheckpoint(recover: boolean) {
    try {
      const res = await triggerCheckpoint.mutate({
        threadId: state.threadId,
        recover,
      });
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

  async function handleForget() {
    try {
      await forgetMemory.mutate({ threadId: state.threadId });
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
    <div className="flex flex-col gap-4 text-sm text-foreground">
      {state.isBlackholeRunning ? (
        <div className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
          FreeHand is paused because <strong className="text-foreground">Blackhole</strong> is enabled. Disable Blackhole in Installed Plugins to activate FreeHand.
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          {canRecover ? (
            <Button
              size="sm"
              variant="default"
              disabled={triggerCheckpoint.isPending}
              onClick={() => void handleCheckpoint(true)}
            >
              Recover Context
            </Button>
          ) : (
            <Button
              size="sm"
              variant="default"
              disabled={!canWarmCheckpoint || triggerCheckpoint.isPending}
              onClick={() => void handleCheckpoint(false)}
            >
              Checkpoint Now
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={!state.activeMemory || forgetMemory.isPending}
            onClick={() => void handleForget()}
          >
            Forget Working Memory
          </Button>
        </div>

        <label
          htmlFor={enabledId}
          className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground"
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

      {state.activeMemory ? (
        <div className="flex flex-col gap-3">
          {state.pinned ? (
            <section className="rounded-md border border-border bg-card p-3">
              <h4 className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Pinned Goal &amp; Constraints
              </h4>
              <div className="text-xs leading-relaxed">
                <Markdown content={state.pinned} />
              </div>
            </section>
          ) : null}

          {state.brief ? (
            <section className="rounded-md border border-border bg-card p-3">
              <h4 className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Active Working Brief (CP #{state.checkpointCount})
              </h4>
              <div className="text-xs leading-relaxed">
                <Markdown content={state.brief} />
              </div>
            </section>
          ) : null}

          {state.mechanicalFooter ? (
            <section className="rounded-md border border-border bg-muted/30 p-3">
              <h4 className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Mechanical Ground Truth
              </h4>
              <div className="text-xs leading-relaxed">
                <Markdown content={state.mechanicalFooter} />
              </div>
            </section>
          ) : null}
        </div>
      ) : (
        <div className="rounded-md border border-border bg-muted/20 px-3 py-3 text-xs text-muted-foreground">
          No active working memory yet. The agent can call{" "}
          <code className="font-mono text-foreground">freehand_checkpoint</code>{" "}
          at a phase boundary, or use{" "}
          <strong className="text-foreground">Checkpoint Now</strong> when the
          thread is idle.
        </div>
      )}

      {state.checkpoints.length > 0 ? (
        <section className="flex flex-col gap-1.5">
          <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Checkpoint History (CP #1..#{state.checkpoints.length})
          </h4>
          <div className="flex flex-col gap-1.5">
            {state.checkpoints.map((cp, index) => {
              const isOpen = Boolean(expandedCps[cp.cpNumber]);
              const prev = index > 0 ? state.checkpoints[index - 1] : undefined;
              return (
                <div
                  key={cp.cpNumber}
                  className="rounded-md border border-border bg-card"
                >
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => toggleCp(cp.cpNumber)}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-muted/40"
                  >
                    <span className="font-medium text-foreground">
                      CP #{cp.cpNumber} · {formatTriggerLabel(cp.triggerKind)}
                    </span>
                    <span className="tabular-nums text-muted-foreground">
                      {formatTokenDelta(cp, prev)} · clear #{cp.clearSeq}
                    </span>
                  </button>
                  {isOpen ? (
                    <div className="flex flex-col gap-2 border-t border-border px-3 py-2.5 text-xs">
                      {cp.pinned ? (
                        <div>
                          <div className="mb-1 font-medium text-muted-foreground">
                            Pinned
                          </div>
                          <Markdown content={cp.pinned} />
                        </div>
                      ) : null}
                      <div>
                        <div className="mb-1 font-medium text-muted-foreground">
                          Brief
                        </div>
                        <Markdown content={cp.brief} />
                      </div>
                      <div>
                        <div className="mb-1 font-medium text-muted-foreground">
                          Mechanical Footer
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
  const { thread } = experimental_useThread(threadId);
  const query = experimental_useRpcQuery({
    contract: appRpcContract,
    method: "getThreadState",
    input: { threadId },
  });
  const triggerCheckpoint = experimental_useRpcMutation({
    contract: appRpcContract,
    method: "triggerCheckpoint",
  });

  const state = query.data;
  if (!state) return null;

  const threadStatus = thread?.status ?? null;
  const showRecover = !state.isBlackholeRunning && state.canRecoverOverflow;
  const showCheckpoint =
    !state.isBlackholeRunning &&
    !showRecover &&
    state.enabled &&
    threadStatus === "idle";

  async function runQuickAction(recover: boolean) {
    try {
      const res = await triggerCheckpoint.mutate({ threadId, recover });
      toast.success(res.message);
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: recover
          ? "Failed to recover context overflow"
          : "Failed to trigger FreeHand checkpoint",
      });
    }
  }

  const actionControl = showRecover ? (
    <Button
      size="sm"
      variant="outline"
      className="h-6 px-2 text-xs"
      disabled={triggerCheckpoint.isPending}
      onClick={() => void runQuickAction(true)}
    >
      Recover
    </Button>
  ) : showCheckpoint ? (
    <Button
      size="sm"
      variant="outline"
      className="h-6 px-2 text-xs"
      disabled={triggerCheckpoint.isPending}
      onClick={() => void runQuickAction(false)}
    >
      Checkpoint
    </Button>
  ) : undefined;

  const trailingText =
    state.isBlackholeRunning
      ? "Paused"
      : !state.enabled
        ? "Off"
        : state.lastUsedTokens > 0 && state.effectiveCeilingTokens
          ? `${formatCompactTokens(state.lastUsedTokens)} / ${formatCompactTokens(state.effectiveCeilingTokens)}`
          : state.checkpointCount > 0
            ? `CP #${state.checkpointCount}`
            : undefined;

  return (
    <>
      <ThreadContextCardRow
        label={formatStatusLabel(state)}
        trailing={trailingText}
        action={actionControl}
        title="Inspect FreeHand working memory"
        onClick={() => setOpen(true)}
      />

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[80vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>FreeHand Working Memory</DialogTitle>
            <DialogDescription>{formatStatusLabel(state)}</DialogDescription>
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
      className="inline-flex items-center gap-1.5 truncate text-xs text-muted-foreground hover:text-foreground"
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
  const triggerCheckpoint = experimental_useRpcMutation({
    contract: appRpcContract,
    method: "triggerCheckpoint",
  });

  const state = query.data;
  if (!state || state.isBlackholeRunning) return null;

  const showRecover = state.canRecoverOverflow;
  const showCheckpoint = !showRecover && state.enabled && thread?.status === "idle";
  if (!showRecover && !showCheckpoint) return null;

  async function runAction() {
    try {
      const res = await triggerCheckpoint.mutate({
        threadId,
        recover: showRecover,
      });
      toast.success(res.message);
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: showRecover
          ? "Failed to recover context overflow"
          : "Failed to trigger FreeHand checkpoint",
      });
    }
  }

  return (
    <Button
      size="sm"
      variant="outline"
      className="h-6 px-2 text-xs"
      disabled={triggerCheckpoint.isPending}
      onClick={() => void runAction()}
    >
      {showRecover ? "Recover" : "Checkpoint"}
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
    <div className="flex flex-col gap-3 rounded-md border border-border bg-card p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          FreeHand Working Memory
        </span>
        <button
          ref={collapseRef}
          type="button"
          onClick={onToggle}
          className="text-xs text-muted-foreground hover:text-foreground"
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
