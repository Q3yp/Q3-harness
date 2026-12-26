import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  formatHostedThreadLink,
  guessThreadLinkRef,
  threadLinkCandidates,
  type ThreadLink,
  type ThreadReplyEmbed,
} from "@t3tools/shared/threadLinks";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  Columns2Icon,
  MessagesSquareIcon,
} from "lucide-react";
import { type MouseEvent as ReactMouseEvent, type ReactNode, useState } from "react";

import { configuredHostedAppUrl } from "../../hostedPairing";
import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { useProject, useThreadRefs, useThreadShell } from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "../../state/environments";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { MarkdownThreadLink } from "./MarkdownThreadLink";

export function MarkdownThreadReplyDrawer(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly link: ThreadLink & { readonly embed: ThreadReplyEmbed };
  readonly label: string | null;
  readonly renderMarkdown: (input: {
    readonly text: string;
    readonly cwd: string | undefined;
    readonly threadRef: ScopedThreadRef;
  }) => ReactNode;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [isOpen, setIsOpen] = useState(false);

  const candidates = threadLinkCandidates(props.link, props.environmentId);
  const writtenRef = candidates[0]!;
  const written = useThreadShell(writtenRef);
  const saved = useEnvironmentIdentities().some(
    (environment) => environment.environmentId === writtenRef.environmentId,
  );
  const connected = useConnectedEnvironmentIds().includes(writtenRef.environmentId);
  const linkedLabel = useLinkedEnvironments(
    connected || writtenRef.environmentId === props.environmentId ? null : props.environmentId,
    writtenRef.environmentId,
  ).get(writtenRef.environmentId);
  const linked =
    resolveLinkedThreadOpen({
      environmentId: writtenRef.environmentId,
      viaEnvironmentId: props.environmentId,
      own: saved ? { connected } : undefined,
      linked: linkedLabel !== undefined,
    }) === "linked";
  const reachable = saved && !linked;

  const lookup = useEnvironmentQuery(
    written === null && reachable
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId: writtenRef.environmentId,
          input: { threadIds: candidates.map((ref) => ref.threadId) },
        })
      : null,
  );
  const settled = lookup.isSuccess && !lookup.isPending;
  const target =
    written !== null
      ? { ref: writtenRef, metadata: written }
      : (candidates.flatMap((ref) => {
          const metadata = lookup.data?.[ref.threadId];
          return metadata ? [{ ref, metadata }] : [];
        })[0] ?? null);
  const missing = target === null && (settled || !reachable);
  const guess = missing && props.link.environmentId === null;
  const refs = useThreadRefs(guess);
  const remoteRef = guess
    ? guessThreadLinkRef(
        props.link,
        refs.filter((ref) => ref.environmentId !== writtenRef.environmentId),
      )
    : null;
  const remote = useThreadShell(remoteRef);
  const resolved = target ?? (remoteRef && remote ? { ref: remoteRef, metadata: remote } : null);

  const ref = resolved?.ref ?? writtenRef;
  const resolvedShell = resolved?.ref === remoteRef ? remote : written;

  const messageQuery = useEnvironmentQuery(
    isOpen && reachable && !(missing && resolved === null)
      ? orchestrationEnvironment.threadMessage({
          environmentId: ref.environmentId,
          input: {
            threadId: ref.threadId,
            ...(props.link.embed.messageId === undefined
              ? {}
              : { messageId: props.link.embed.messageId }),
            ...(props.link.embed.itemId === undefined ? {} : { itemId: props.link.embed.itemId }),
          },
        })
      : null,
  );

  const fetchedMessage = messageQuery.data?.message ?? null;
  const projectId = resolved?.metadata.projectId ?? fetchedMessage?.projectId ?? null;
  const project = useProject(projectId ? scopeProjectRef(ref.environmentId, projectId) : null);

  if (linked || (missing && resolved === null)) {
    return (
      <MarkdownThreadLink
        environmentId={props.environmentId}
        threadRef={props.threadRef}
        link={props.link}
        label={props.label}
      />
    );
  }

  const threadTitle =
    resolved?.metadata.title.trim() || fetchedMessage?.threadTitle.trim() || gt`Thread`;
  const customLabel = props.label?.trim() || null;
  const primaryTitle = customLabel ?? threadTitle;
  const secondaryTitle = customLabel !== null && customLabel !== threadTitle ? threadTitle : null;
  const copyMarkdown = formatHostedThreadLink(ref, primaryTitle, configuredHostedAppUrl());

  const handleOpenThreadClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    event.stopPropagation();
    if (resolvedShell?.lineage.sideChat !== true || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(resolveThreadOpenRoute(ref, resolvedShell, false)),
    });
  };

  const resolvedCwd =
    fetchedMessage?.cwd ?? resolvedShell?.worktreePath ?? project?.workspaceRoot ?? undefined;

  return (
    <div
      data-thread-reply-drawer=""
      data-thread-reply-drawer-open={isOpen ? "true" : "false"}
      data-markdown-copy={isOpen ? undefined : copyMarkdown}
      className="my-2.5 overflow-hidden rounded-xl border border-border/70 bg-card/55 text-foreground"
    >
      <Collapsible open={isOpen} onOpenChange={setIsOpen}>
        <div className="flex min-w-0 items-center gap-2 px-3.5 py-2.5">
          <CollapsibleTrigger
            aria-label={
              isOpen
                ? gt`Collapse thread reply: ${{ title: primaryTitle }}`
                : gt`Expand thread reply: ${{ title: primaryTitle }}`
            }
            data-thread-reply-drawer-trigger=""
            className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-1 py-0.5 -mx-1 text-start text-sm font-medium text-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform duration-150",
                isOpen && "rotate-90",
              )}
            />
            {project ? (
              <ProjectFavicon project={project} className="size-4 shrink-0" />
            ) : (
              <MessagesSquareIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            )}
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              <span className="truncate text-sm font-medium text-foreground" dir="auto">
                {primaryTitle}
              </span>
              {secondaryTitle ? (
                <span
                  className="hidden truncate text-xs font-normal text-muted-foreground sm:inline"
                  dir="auto"
                >
                  {secondaryTitle}
                </span>
              ) : null}
            </span>
          </CollapsibleTrigger>
          <div className="flex shrink-0 items-center gap-1" data-thread-find-ignore="true">
            {props.threadRef !== undefined &&
            ref.environmentId === props.threadRef.environmentId &&
            ref.threadId !== props.threadRef.threadId ? (
              <Button
                variant="ghost-muted"
                size="xs"
                onClick={(event) => {
                  event.stopPropagation();
                  if (props.threadRef) {
                    useRightPanelStore.getState().openThread(props.threadRef, ref.threadId);
                  }
                }}
                aria-label={gt`Open in split view: ${{ title: threadTitle }}`}
              >
                <Columns2Icon aria-hidden />
                <span>
                  <T>Split view</T>
                </span>
              </Button>
            ) : null}
            <Button
              variant="ghost-muted"
              size="xs"
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId: ref.environmentId, threadId: ref.threadId }}
                  draggable={false}
                  onClick={handleOpenThreadClick}
                />
              }
              aria-label={gt`Open thread: ${{ title: threadTitle }}`}
            >
              <span>
                <T>Open thread</T>
              </span>
              <ArrowUpRightIcon aria-hidden />
            </Button>
          </div>
        </div>
        <CollapsiblePanel>
          <div
            data-thread-reply-drawer-body=""
            className="border-t border-border/50 bg-background/45"
          >
            {!messageQuery.isSuccess && messageQuery.error === null ? (
              <div className="px-4 py-3.5 text-sm text-muted-foreground">
                <T>Loading reply…</T>
              </div>
            ) : messageQuery.error !== null && !messageQuery.isSuccess ? (
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5 text-sm text-muted-foreground">
                <span>
                  <T>Could not load this thread reply.</T>
                </span>
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="xs"
                  onClick={() => {
                    messageQuery.refresh();
                  }}
                >
                  <T>Retry</T>
                </Button>
              </div>
            ) : fetchedMessage === null ? (
              <div className="px-4 py-3.5 text-sm text-muted-foreground">
                <T>The referenced reply is unavailable.</T>
              </div>
            ) : (
              <>
                <div className="px-4 py-3.5">
                  {props.renderMarkdown({
                    text: fetchedMessage.text,
                    cwd: resolvedCwd,
                    threadRef: ref,
                  })}
                </div>
                <div
                  data-thread-find-ignore="true"
                  className="flex items-center justify-end border-t border-border/40 px-3 py-1.5"
                >
                  <Button
                    type="button"
                    variant="ghost-muted"
                    size="xs"
                    onClick={() => setIsOpen(false)}
                  >
                    <ChevronUpIcon aria-hidden />
                    <T>Collapse</T>
                  </Button>
                </div>
              </>
            )}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
