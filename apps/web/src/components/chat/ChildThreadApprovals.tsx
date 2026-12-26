import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon, PanelRightOpenIcon } from "lucide-react";
import { useState } from "react";
import { useRightPanelStore } from "../../rightPanelStore";
import { useProjects } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import {
  childThreadApprovalsAtom,
  masterDerivedApprovalsAtom,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ApprovalText } from "./ApprovalText";
import { InlineButton } from "../ui/button";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";

function ChildApproval({
  entry,
  projectTitle,
  onOpenSplit,
  onOpenThread,
  pagination,
}: {
  entry: ChildThreadApproval;
  projectTitle?: string | undefined;
  onOpenSplit?: (() => void) | undefined;
  onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  pagination?:
    | {
        readonly index: number;
        readonly total: number;
        readonly onPrev: () => void;
        readonly onNext: () => void;
      }
    | undefined;
}) {
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { approval } = entry;
  const sourceLabel = projectTitle ? `[${projectTitle}] ${entry.title}` : entry.title;
  const childLink = (
    <InlineButton onClick={() => onOpenThread(entry.thread.threadId, entry.thread.environmentId)}>
      {sourceLabel}
    </InlineButton>
  );
  return (
    <section
      aria-label={gt`Approval from ${{ title: sourceLabel }}`}
      className="rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="min-w-0 truncate font-medium">
          <T>
            Approval needed from <Var>{childLink}</Var>
          </T>
        </p>
        <div className="flex shrink-0 items-center gap-1.5">
          {pagination && pagination.total > 1 ? (
            <span className="inline-flex items-center gap-0.5 text-2xs tabular-nums text-muted-foreground">
              <Button
                variant="ghost-muted"
                size="icon-micro"
                onClick={pagination.onPrev}
                aria-label={gt`Previous approval`}
              >
                <ChevronLeftIcon aria-hidden />
              </Button>
              <span>
                {pagination.index + 1}/{pagination.total}
              </span>
              <Button
                variant="ghost-muted"
                size="icon-micro"
                onClick={pagination.onNext}
                aria-label={gt`Next approval`}
              >
                <ChevronRightIcon aria-hidden />
              </Button>
            </span>
          ) : null}
          {onOpenSplit ? (
            <Button variant="ghost-muted" size="xs" onClick={onOpenSplit}>
              <PanelRightOpenIcon aria-hidden />
              <span>
                <T>Split view</T>
              </span>
            </Button>
          ) : null}
        </div>
      </div>
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 text-warning">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : null}
      {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
      {approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={entry.thread.environmentId}
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={async (requestId, decision) => {
            if (!canRespond || responding) return;
            setResponding(true);
            setError(null);
            const result = await respond({
              environmentId: entry.thread.environmentId,
              input: { threadId: entry.thread.threadId, requestId, decision },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              setError(
                failure instanceof Error
                  ? failure.message
                  : gt`Failed to submit approval decision.`,
              );
            }
            setResponding(false);
            return result;
          }}
        />
      </div>
      {error !== null ? (
        <p role="alert" className="mt-2 text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function ChildThreadApprovals({
  threadRef,
  isMasterThread = false,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef | null;
  isMasterThread?: boolean;
  onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const childApprovals = useAtomValue(childThreadApprovalsAtom(isMasterThread ? null : threadRef));
  const masterApprovals = useAtomValue(
    masterDerivedApprovalsAtom(isMasterThread ? threadRef : null),
  );
  const projects = useProjects();
  const [activeIndex, setActiveIndex] = useState(0);

  const approvals = isMasterThread ? masterApprovals : childApprovals;
  if (approvals.length === 0) return null;

  const projectTitleByKey = isMasterThread
    ? new Map(projects.map((project) => [`${project.environmentId}:${project.id}`, project.title]))
    : null;

  const projectTitleFor = (entry: {
    readonly thread: ScopedThreadRef;
    readonly projectId?: string;
  }) =>
    projectTitleByKey && entry.projectId
      ? projectTitleByKey.get(`${entry.thread.environmentId}:${entry.projectId}`)
      : undefined;

  const openInSplit = (target: ScopedThreadRef) => {
    if (!threadRef) return;
    useRightPanelStore.getState().openThread(threadRef, target.threadId);
  };

  const clampedIndex = Math.min(Math.max(activeIndex, 0), approvals.length - 1);
  const activeEntry = approvals[clampedIndex];
  if (!activeEntry) return null;

  return (
    <div className="rounded-t-xl bg-background pb-2">
      <ChildApproval
        key={JSON.stringify([
          activeEntry.thread.environmentId,
          activeEntry.thread.threadId,
          activeEntry.approval.requestId,
        ])}
        entry={activeEntry}
        projectTitle={projectTitleFor(activeEntry)}
        onOpenSplit={isMasterThread ? () => openInSplit(activeEntry.thread) : undefined}
        onOpenThread={onOpenThread}
        pagination={
          approvals.length > 1
            ? {
                index: clampedIndex,
                total: approvals.length,
                onPrev: () =>
                  setActiveIndex((current) => (current <= 0 ? approvals.length - 1 : current - 1)),
                onNext: () =>
                  setActiveIndex((current) => (current >= approvals.length - 1 ? 0 : current + 1)),
              }
            : undefined
        }
      />
    </div>
  );
}
