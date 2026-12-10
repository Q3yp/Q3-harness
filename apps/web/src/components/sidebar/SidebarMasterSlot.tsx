import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { groupDifferences } from "@t3tools/client-runtime/state/thread-groups";
import type { ScopedThreadRef, ThreadGroup } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react";
import { BotIcon, PlusIcon } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";

import { useUiStateStore } from "~/uiStateStore";
import type { SnoozePreset } from "../Sidebar.snooze";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarThreadGroup, type SidebarThreadGroupOutline } from "./SidebarThreadGroup";
import { isMasterGroupFinished, resolveMasterGroupTopStatus } from "./sidebarThreadStatus";

const DEFAULT_MASTER_TITLES = new Set(["", "master", "new thread", "新建会话"]);

function isDefaultMasterTitle(title: string): boolean {
  return DEFAULT_MASTER_TITLES.has(title.trim().toLowerCase());
}

const EMPTY_THREADS: ReadonlyArray<EnvironmentThreadShell> = [];

interface SidebarMasterSlotProps {
  readonly masterWorkspaceRoot: string | null;
  readonly masterThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly derivedThreadsByMasterKey: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>;
  readonly orphanDerivedThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly routeRowThreadKey: string | null;
  readonly isMasterDraftRouteActive: boolean;
  readonly isOpening: boolean;
  readonly logicalProjectKeys: ReadonlyMap<string, string>;
  readonly timestampFormat: TimestampFormat;
  readonly snoozeNow: string;
  readonly renamingThreadKey: string | null;
  readonly renamingTitle: string;
  readonly canOperateThreads: (
    threads: ReadonlyArray<EnvironmentThreadShell>,
    triage?: boolean,
  ) => boolean;
  readonly onOpenMaster: (thread?: EnvironmentThreadShell | null) => void;
  readonly onNewMaster: () => void;
  readonly onSettleThreads: (threadKeys: ReadonlyArray<string>) => void;
  readonly onSnoozeThreads: (
    threads: ReadonlyArray<EnvironmentThreadShell>,
    choice: Pick<SnoozePreset, "snoozedUntil">,
  ) => void;
  readonly onUngroupThreads: (
    group: ThreadGroup,
    threads: ReadonlyArray<EnvironmentThreadShell>,
  ) => void;
  readonly onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onRenameTitleChange: (value: string) => void;
  readonly onCommitRename: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onCancelRename: () => void;
  readonly onDeleteMasterThread: (thread: EnvironmentThreadShell) => void;
  readonly renderChildRow: (
    thread: EnvironmentThreadShell,
    outline: SidebarThreadGroupOutline,
    isLast: boolean,
  ) => ReactNode;
}

export function SidebarMasterSlot({
  masterWorkspaceRoot,
  masterThreads,
  derivedThreadsByMasterKey,
  orphanDerivedThreads,
  routeRowThreadKey,
  isMasterDraftRouteActive,
  isOpening,
  logicalProjectKeys,
  timestampFormat,
  snoozeNow,
  renamingThreadKey,
  renamingTitle,
  canOperateThreads,
  onOpenMaster,
  onNewMaster,
  onSettleThreads,
  onSnoozeThreads,
  onUngroupThreads,
  onStartRename,
  onRenameTitleChange,
  onCommitRename,
  onCancelRename,
  onDeleteMasterThread,
  renderChildRow,
}: SidebarMasterSlotProps) {
  const gt = useGT();
  const localLastVisitedByKey = useUiStateStore((state) => state.threadLastVisitedAtById);
  // Master groups default to collapsed, auto-expand when focused, and auto-collapse when focus leaves.
  // A manual chevron toggle overrides only while staying on the same route.
  const [manualToggle, setManualToggle] = useState<{
    readonly routeKey: string | null;
    readonly groupId: string;
    readonly expanded: boolean;
  } | null>(null);

  const newMasterButton = (
    <SharedTooltipTrigger
      side="right"
      label={<T>New Master session</T>}
      render={
        <Button
          type="button"
          data-testid="sidebar-master-new-button"
          size="icon-xs"
          variant="ghost-muted"
          disabled={isOpening}
          aria-label={gt`New Master session`}
          onClick={onNewMaster}
        >
          <PlusIcon aria-hidden />
        </Button>
      }
    />
  );

  // Fresh install or all Master instances settled: keep the classic single entry + '+' button.
  if (masterThreads.length === 0 && !isMasterDraftRouteActive) {
    const masterButton = (
      <button
        type="button"
        data-testid="sidebar-master-slot"
        disabled={isOpening}
        onClick={() => onOpenMaster(null)}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
      >
        <BotIcon className="size-3.5 shrink-0 text-sidebar-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{gt`Master`}</span>
      </button>
    );

    const orphanOutline: SidebarThreadGroupOutline | null =
      orphanDerivedThreads.length > 0
        ? {
            id: "group:active:master:orphan",
            group: { id: "master:orphan", name: gt`Master` },
            members: orphanDerivedThreads,
            partial: false,
            section: "active",
            differences: groupDifferences(
              orphanDerivedThreads,
              (t) =>
                logicalProjectKeys.get(`${t.environmentId}:${t.projectId}`) ??
                `${t.environmentId}:${t.projectId}`,
            ),
            active:
              routeRowThreadKey !== null &&
              orphanDerivedThreads.some(
                (child) =>
                  scopedThreadKey(scopeThreadRef(child.environmentId, child.id)) ===
                  routeRowThreadKey,
              ),
            collapsed: false,
            sharedWakeAt: null,
          }
        : null;

    return (
      <div
        data-testid="sidebar-master-stack"
        className="mt-1.5 border-b border-sidebar-border/50 pb-2"
      >
        <div className="flex items-center gap-1">
          {masterWorkspaceRoot ? (
            <SharedTooltipTrigger
              side="right"
              label={
                <div className="space-y-0.5">
                  <div className="font-medium">
                    <T>Master Assistant</T>
                  </div>
                  <div className="font-mono text-2xs opacity-80">{masterWorkspaceRoot}</div>
                </div>
              }
              render={masterButton}
            />
          ) : (
            masterButton
          )}
          {newMasterButton}
        </div>
        {orphanOutline ? (
          <ul className="mt-0.5 flex flex-col gap-0.5">
            {orphanDerivedThreads.map((child, idx) =>
              renderChildRow(child, orphanOutline, idx === orphanDerivedThreads.length - 1),
            )}
          </ul>
        ) : null}
      </div>
    );
  }

  const totalInstances = masterThreads.length + (isMasterDraftRouteActive ? 1 : 0);
  const hasAnyGroupedMaster = masterThreads.some((master) => {
    const key = scopedThreadKey(scopeThreadRef(master.environmentId, master.id));
    return (derivedThreadsByMasterKey.get(key)?.length ?? 0) > 0;
  });
  const projectKeyFor = (thread: EnvironmentThreadShell) => {
    const key = `${thread.environmentId}:${thread.projectId}`;
    return logicalProjectKeys.get(key) ?? key;
  };

  return (
    <div
      data-testid="sidebar-master-stack"
      className="mt-1.5 border-b border-sidebar-border/50 pb-2"
    >
      <ul
        data-testid="sidebar-master-slot"
        className="flex max-h-[42vh] flex-col gap-0.5 overflow-y-auto pr-0.5"
      >
        {masterThreads.map((master, index) => {
          const masterRef = scopeThreadRef(master.environmentId, master.id);
          const masterKey = scopedThreadKey(masterRef);
          const children = derivedThreadsByMasterKey.get(masterKey) ?? EMPTY_THREADS;
          const members: ReadonlyArray<EnvironmentThreadShell> = [master, ...children];
          const groupId = master.group?.id ?? `master:${master.id}`;
          const group: ThreadGroup = master.group ?? {
            id: groupId,
            name: master.title || gt`Master`,
          };
          const isPrimaryMaster = index === 0;
          const isMasterActive = routeRowThreadKey === masterKey;
          const isChildActive =
            routeRowThreadKey !== null &&
            children.some(
              (child) =>
                scopedThreadKey(scopeThreadRef(child.environmentId, child.id)) ===
                routeRowThreadKey,
            );
          const isGroupFocused = isMasterActive || isChildActive;
          const hasMatchingManualOverride =
            manualToggle !== null &&
            manualToggle.routeKey === routeRowThreadKey &&
            manualToggle.groupId === groupId;
          const expanded =
            children.length > 0 &&
            (hasMatchingManualOverride ? manualToggle.expanded : isGroupFocused);
          const collapsed = children.length > 0 && !expanded;

          const outline: SidebarThreadGroupOutline = {
            id: `group:active:${groupId}`,
            group,
            members,
            partial: false,
            section: "active",
            differences: groupDifferences(members, projectKeyFor),
            active: isGroupFocused,
            collapsed,
            sharedWakeAt: null,
          };

          const trimmedTitle = master.title.trim();
          const defaultTitle = isDefaultMasterTitle(trimmedTitle);
          const masterIndex = index + 1;
          const ariaLabel = defaultTitle
            ? totalInstances > 1
              ? `${gt`Master`} #${masterIndex}`
              : gt`Master`
            : `${gt`Master`} · ${trimmedTitle}`;
          const label = defaultTitle ? (
            <>
              <span className="truncate">{gt`Master`}</span>
              {totalInstances > 1 ? (
                <span className="shrink-0 font-mono text-2xs font-normal text-sidebar-muted-foreground/70">
                  #{masterIndex}
                </span>
              ) : null}
            </>
          ) : (
            <span className="min-w-0 flex-1 truncate">{trimmedTitle}</span>
          );

          const statusBadge = resolveMasterGroupTopStatus(
            {
              master,
              children,
              collapsed,
              activeThreadKey: routeRowThreadKey,
              localLastVisitedByKey,
            },
            gt,
          );
          const canOneClickSettle = !isPrimaryMaster && isMasterGroupFinished(members);

          return (
            <Fragment key={masterKey}>
              <SidebarThreadGroup
                outline={outline}
                canEdit={canOperateThreads(members)}
                canSettle={canOperateThreads(members, true)}
                canPin={false}
                onPin={() => {}}
                draggable={false}
                contextDrag={false}
                timestampFormat={timestampFormat}
                snoozeNow={snoozeNow}
                onToggle={() =>
                  setManualToggle({
                    routeKey: routeRowThreadKey,
                    groupId,
                    expanded: !expanded,
                  })
                }
                onSettle={() =>
                  onSettleThreads(
                    members.map((member) =>
                      scopedThreadKey(scopeThreadRef(member.environmentId, member.id)),
                    ),
                  )
                }
                onSnooze={(choice) => onSnoozeThreads(members, choice)}
                onWake={() => {}}
                onEdit={(action) => {
                  if (action === "dissolve" && master.group) {
                    onUngroupThreads(master.group, members);
                  } else if (action === "rename") {
                    onStartRename(masterRef, master.title);
                  }
                }}
                newThreadDestinations={() => []}
                onNewThread={() => {}}
                masterHead={{
                  label,
                  ariaLabel,
                  childCount: children.length,
                  reserveToggleSlot: hasAnyGroupedMaster,
                  isActive: isMasterActive,
                  statusBadge,
                  canOneClickSettle,
                  isRenaming: renamingThreadKey === masterKey,
                  renamingTitle: renamingThreadKey === masterKey ? renamingTitle : "",
                  hasExplicitGroup: master.group != null,
                  onSelect: () => {
                    setManualToggle(null);
                    onOpenMaster(master);
                  },
                  onRenameTitleChange,
                  onCommitRename: () => onCommitRename(masterRef, renamingTitle),
                  onCancelRename,
                  onRenameThread: () => onStartRename(masterRef, master.title),
                  onDeleteThread: () => onDeleteMasterThread(master),
                }}
                trailingSlot={index === 0 ? newMasterButton : undefined}
              />
              {!collapsed
                ? children.map((child, childIdx) =>
                    renderChildRow(child, outline, childIdx === children.length - 1),
                  )
                : null}
            </Fragment>
          );
        })}

        {isMasterDraftRouteActive ? (
          <li className="flex h-8 shrink-0 list-none items-center gap-0.5">
            <div className="flex h-7 min-w-0 flex-1 items-center gap-0.5">
              {hasAnyGroupedMaster ? <span className="h-6 w-5 shrink-0" aria-hidden /> : null}
              <div
                data-testid="sidebar-master-draft-row"
                aria-current="page"
                className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md bg-sidebar-row-active px-1.5 text-left text-xs font-medium text-sidebar-foreground"
              >
                <BotIcon className="size-3.5 shrink-0 text-sidebar-foreground" aria-hidden />
                <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate">
                  <span className="truncate">{gt`Master`}</span>
                  {totalInstances > 1 ? (
                    <span className="shrink-0 font-mono text-2xs font-normal text-sidebar-muted-foreground/80">
                      #{masterThreads.length + 1}
                    </span>
                  ) : null}
                </span>
              </div>
            </div>
            {masterThreads.length === 0 ? newMasterButton : null}
          </li>
        ) : null}
      </ul>
    </div>
  );
}
