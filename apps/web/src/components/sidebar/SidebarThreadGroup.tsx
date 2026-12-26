import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  threadGroupPullRequestCount,
  threadGroups,
  type ThreadGroupDestination,
} from "@t3tools/client-runtime/state/thread-groups";
import {
  canSnooze,
  hasQueuedTurnStart,
  QUEUED_TURN_START_GRACE_MS,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import * as Schema from "effect/Schema";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { observeResize } from "~/lib/observeResize";
import { useUiStateStore } from "../../uiStateStore";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "../Sidebar.snooze";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { ProjectIconColor } from "@t3tools/contracts/project";
import { T, useGT, useMessages } from "gt-react";
import {
  AlarmClockOffIcon,
  BotIcon,
  CheckIcon,
  ClockIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  EllipsisIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  SquarePenIcon,
  Trash2Icon,
  Undo2Icon,
  UngroupIcon,
} from "lucide-react";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { ThreadGroupIcon } from "../ProjectFavicon";
import { projectIconTintClassName } from "../../projectIconColors";
import {
  animateSidebarLayoutChanges,
  resolveThreadLastVisitedAt,
  type SidebarSection,
} from "../Sidebar.logic";
import {
  SIDEBAR_GROUP_DRAG_OFFSET,
  SIDEBAR_SORTABLE_DRAG_DISABLED,
  SIDEBAR_SORTABLE_DRAG_ENABLED,
  SnoozeWakeLabel,
  TopStatusIcon,
  resolveThreadStatusPresentation,
} from "./SidebarThreadRow";
import { type SidebarTopStatusBadge } from "./sidebarThreadStatus";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
  MenuSub,
  MenuSubTrigger,
  MenuSubPopup,
  MenuItemDetail,
} from "../ui/menu";

type Thread = EnvironmentThreadShell;
export interface SidebarThreadGroupOutline {
  readonly id: string;
  readonly group: ThreadGroup;
  readonly members: readonly Thread[];
  /** The Settled page lists only some of the group's loaded settled threads. */
  readonly partial: boolean;
  readonly section: SidebarSection;
  readonly active: boolean;
  readonly collapsed: boolean;
  readonly sharedWakeAt: string | null;
}

type Outline = SidebarThreadGroupOutline;

// Lower is more urgent. A status left out, like offline, leaves the heading its count.
const HEADING_STATUS_RANK: Partial<Record<ThreadListStatus, number>> = {
  input: 0,
  approval: 1,
  request: 2,
  limited: 2,
  failed: 3,
  preparing: 4,
  working: 4,
  background: 5,
  waiting: 5,
};
const UNREAD_DONE_RANK = 6;

/** The status of the member whose row status is most urgent, or null when none has one. */
function resolveHeadingStatus(
  members: readonly Thread[],
  localLastVisitedAtById: Readonly<Record<string, string>>,
) {
  let best: { status: ThreadListStatus; unread: boolean; goal: boolean; rank: number } | null =
    null;
  for (const thread of members) {
    const lastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
    );
    const row = { ...thread, lastVisitedAt };
    const status = resolveThreadListRowStatus(row);
    const unread = status === "ready" && hasUnseenCompletion(row);
    const rank =
      status === "ready" ? (unread ? UNREAD_DONE_RANK : undefined) : HEADING_STATUS_RANK[status];
    if (rank !== undefined && (best === null || rank < best.rank)) {
      best = { status, unread, goal: thread.goal?.status === "active", rank };
    }
  }
  return best;
}

/** The group of a heading's row id. Undefined for a thread row. */
export const outlineGroupId = (rowId: string) => /^group:[a-z]+:(.+)$/.exec(rowId)?.[1];
/** The section a heading's row id lists in. */
export const outlineSection = (rowId: string) => /^group:([a-z]+):/.exec(rowId)?.[1];

// Snoozed and Settled hold threads set aside, so their groups start collapsed.
const startsCollapsed = (section: SidebarSection) => section === "snoozed" || section === "settled";

// A saved key is a group toggled away from how its section starts. Pinned and Active cannot
// list the same group together, so sharing the bare group id preserves the state across
// pin/unpin and keeps existing saved entries working. Parked shelves keep section-scoped keys
// so toggling there never collapses or expands the same group above the viewport.
function collapseKey(section: SidebarSection, groupId: string) {
  return startsCollapsed(section) ? `${section}:${groupId}` : groupId;
}

// One outline for each group in each section. `toggled` holds collapse keys.
function sidebarOutlines(
  sections: ReadonlyArray<readonly [SidebarSection, readonly Thread[]]>,
  toggled: ReadonlySet<string>,
  activeKey: string | null,
  settledThreads: readonly Thread[],
  loadedThreads: readonly Thread[],
) {
  const result = new Map<string, Outline>();
  const settledGroups = threadGroups(settledThreads);
  // A group's icon lives on its members; the first that has one shows in every section.
  const groupIcons = new Map<string, NonNullable<ThreadGroup["icon"]>>();
  for (const thread of loadedThreads) {
    if (thread.group?.icon && !groupIcons.has(thread.group.id))
      groupIcons.set(thread.group.id, thread.group.icon);
  }
  for (const [section, threads] of sections) {
    for (const [groupId, members] of threadGroups(threads)) {
      const keys = members.map((t) => scopedThreadKey(scopeThreadRef(t.environmentId, t.id)));
      const id = `group:${section}:${groupId}`;
      const group = members[0]!.group!;
      const icon = groupIcons.get(groupId);
      const outline = {
        id,
        group: icon ? { ...group, icon } : group,
        section,
        members,
        partial:
          section === "settled" && (settledGroups.get(groupId)?.length ?? 0) > members.length,
        active: activeKey !== null && keys.includes(activeKey),
        collapsed: toggled.has(collapseKey(section, groupId)) !== startsCollapsed(section),
        sharedWakeAt:
          section === "snoozed" && members.every((t) => t.snoozedUntil === members[0]!.snoozedUntil)
            ? (members[0]!.snoozedUntil ?? null)
            : null,
      };
      for (const key of keys) result.set(key, outline);
    }
  }
  return result;
}

const COLLAPSED_GROUPS_KEY = "t3code:sidebar:collapsed-groups";
const CollapsedGroupIds = Schema.Array(Schema.String);
const MAX_COLLAPSED_GROUPS = 200;
const NO_COLLAPSED_GROUPS: ReadonlyArray<string> = [];

/**
 * The sidebar's group outlines and the collapse state they depend on. This is a hook so that
 * its maps are frozen for the sidebar: a map built in the sidebar's render and read on both
 * sides of a hook call stops the compiler from caching the drag callbacks.
 */
export function useSidebarOutlines(input: {
  readonly sections: ReadonlyArray<readonly [SidebarSection, readonly Thread[]]>;
  readonly routeKey: string | null;
  /** Every thread key the sections list, in order. */
  readonly threadKeys: readonly string[];
  /** Every loaded settled thread, to tell a group the Settled page shows in part. */
  readonly settledThreads: readonly Thread[];
  /** Every loaded thread, so a heading finds its group's icon in a closed section. */
  readonly loadedThreads: readonly Thread[];
}) {
  const { routeKey, threadKeys } = input;
  const [stored, setStored] = useLocalStorage(
    COLLAPSED_GROUPS_KEY,
    NO_COLLAPSED_GROUPS,
    CollapsedGroupIds,
  );
  const toggleGroup = (section: SidebarSection, groupId: string) => {
    const key = collapseKey(section, groupId);
    // The list can hide a group's threads, so ids it does not show stay saved. The cap bounds storage.
    setStored((ids) =>
      ids.includes(key)
        ? ids.filter((id) => id !== key)
        : [...ids, key].slice(-MAX_COLLAPSED_GROUPS),
    );
  };
  const outlines = sidebarOutlines(
    input.sections,
    new Set(stored),
    routeKey,
    input.settledThreads,
    input.loadedThreads,
  );
  return {
    /** By thread key. */
    outlines,
    /** By heading row id. */
    groupOutlines: new Map([...outlines.values()].map((outline) => [outline.id, outline])),
    /** By group id. A group with rows in two sections has two outlines; either names it. */
    groupOutlinesByGroup: new Map(
      [...outlines.values()].map((outline) => [outline.group.id, outline]),
    ),
    toggleGroup,
    // A collapsed group still shows the open thread's row, so settling it finds the thread after it.
    orderedThreadKeys: threadKeys.filter(
      (key) => key === routeKey || !outlines.get(key)?.collapsed,
    ),
  };
}

export interface SidebarMasterGroupHead {
  readonly label: ReactNode;
  readonly ariaLabel: string;
  readonly childCount: number;
  readonly reserveToggleSlot?: boolean;
  readonly isActive: boolean;
  readonly statusBadge: SidebarTopStatusBadge | null;
  readonly canOneClickSettle: boolean;
  readonly isRenaming: boolean;
  readonly renamingTitle: string;
  readonly hasExplicitGroup: boolean;
  readonly onSelect: () => void;
  readonly onRenameTitleChange: (value: string) => void;
  readonly onCommitRename: () => void;
  readonly onCancelRename: () => void;
  readonly onRenameThread: () => void;
  readonly onDeleteThread: () => void;
}

export function SidebarThreadGroup(props: {
  outline: Outline;
  canEdit: boolean;
  canSettle: boolean;
  canPin: boolean;
  /** Pins the threads under the heading, or in Pinned unpins every pinned thread of the group. */
  onPin: (outlineId: string) => void;
  /** Dragging the heading moves the group. */
  draggable: boolean;
  /** The drag left the list, so the heading stays in place. */
  contextDrag: boolean;
  onToggle: () => void;
  onSettle: () => void;
  timestampFormat: TimestampFormat;
  onSnooze: (choice: Pick<SnoozePreset, "snoozedUntil">) => void;
  onWake: () => void;
  onEdit: (action: "rename" | "dissolve") => void;
  /** Read when the menu opens: the projects and machines a new thread in the group can start in. */
  newThreadDestinations: () => readonly ThreadGroupDestination[];
  onNewThread: (projectRef: ScopedProjectRef) => void;
  /** Renders the group header itself as a clickable Master instance row instead of a generic group label. */
  masterHead?: SidebarMasterGroupHead | undefined;
  /** Optional compact control aligned at the end of the row (e.g. top-right '+' button on the first Master row). */
  trailingSlot?: ReactNode;
  tint?: ProjectIconColor | undefined;
}) {
  const gt = useGT();
  const { group, active, collapsed, members, id, section } = props.outline;
  const masterHead = props.masterHead;
  const settled = section === "settled";
  const snoozed = section === "snoozed";
  // Pinning promotes snoozed and settled threads, so those sections do not offer it.
  const pinnable = !settled && !snoozed && masterHead === undefined;
  const m = useMessages();
  const [presets, setPresets] = useState<readonly SnoozePreset[]>([]);
  const [destinations, setDestinations] = useState<readonly ThreadGroupDestination[]>([]);
  const { environmentId } = members[0]!;
  const [menuOpen, setMenuOpen] = useState(false);
  // Right click opens the menu at the pointer; the ⋯ button opens it under the button.
  const [menuPoint, setMenuPoint] = useState<{ x: number; y: number } | null>(null);
  // Read when the menu opens and advanced only at the edges of a member's
  // queued-turn grace, the one clock input to whether the group may snooze. The
  // grace spans both sides of the message time, so a message dated ahead by
  // another device's clock enters it later.
  const [snoozeGateNowMs, setSnoozeGateNowMs] = useState(0);
  const snoozeGateNow = new Date(snoozeGateNowMs).toISOString();
  let snoozeGateEdgeAt: number | null = null;
  if (menuOpen && !snoozed) {
    for (const member of members) {
      const messageAt = Date.parse(member.latestUserMessageAt ?? "");
      if (Number.isNaN(messageAt)) continue;
      if (!hasQueuedTurnStart(member, { now: member.latestUserMessageAt ?? "" })) continue;
      // The grace holds through its last millisecond, so it ends one after.
      for (const edgeAt of [
        messageAt - QUEUED_TURN_START_GRACE_MS,
        messageAt + QUEUED_TURN_START_GRACE_MS + 1,
      ]) {
        if (edgeAt <= snoozeGateNowMs) continue;
        if (snoozeGateEdgeAt === null || edgeAt < snoozeGateEdgeAt) snoozeGateEdgeAt = edgeAt;
      }
    }
  }
  const snoozeGateEdgePassed = useDeadlinePassed(snoozeGateEdgeAt);
  if (snoozeGateEdgePassed && snoozeGateEdgeAt !== null) {
    const edgeAt = snoozeGateEdgeAt;
    // Reading the clock in the updater moves past every edge that passed meanwhile
    // (e.g. across a laptop sleep) in one step.
    setSnoozeGateNowMs(() => Math.max(Date.now(), edgeAt));
  }
  const prepareMenu = () => {
    const now = new Date();
    setSnoozeGateNowMs(now.getTime());
    if (masterHead === undefined) {
      setDestinations(props.newThreadDestinations());
    }
    if (!snoozed) setPresets(resolveSnoozePresets(now, props.timestampFormat, environmentId, m));
  };
  const sharedWake = props.outline.sharedWakeAt;
  const localLastVisitedAtById = useUiStateStore((state) =>
    masterHead === undefined && collapsed ? state.threadLastVisitedAtById : null,
  );
  const headingStatus = localLastVisitedAtById
    ? resolveHeadingStatus(members, localLastVisitedAtById)
    : null;
  const status = headingStatus
    ? resolveThreadStatusPresentation(gt, { ...headingStatus, woke: false })
    : null;
  const pullRequestCount = masterHead === undefined ? threadGroupPullRequestCount(members) : 0;
  const pullRequestLabel = `${pullRequestCount}${props.outline.partial ? "+" : ""}`;
  const { listeners, node, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled: props.draggable ? SIDEBAR_SORTABLE_DRAG_ENABLED : SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  const [cutOffName, setCutOffName] = useState<string | null>(null);
  const dragging = isDragging && !props.contextDrag;
  const offset = dragging ? (transform?.y ?? 0) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the lifted heading's offset to its member rows, so they move in the same frame
  useLayoutEffect(() => {
    const keys = new Set(
      members.map((t) => scopedThreadKey(scopeThreadRef(t.environmentId, t.id))),
    );
    for (
      let row = node.current?.nextElementSibling;
      row instanceof HTMLElement && keys.has(row.dataset.threadItem ?? "");
      row = row.nextElementSibling
    ) {
      if (offset === null) row.style.removeProperty(SIDEBAR_GROUP_DRAG_OFFSET);
      else row.style.setProperty(SIDEBAR_GROUP_DRAG_OFFSET, `${offset}px`);
    }
  }, [members, node, offset]);
  return (
    <li
      ref={setNodeRef}
      // The gap above is padding: the drag preview sums row heights and ignores margins.
      className={cn(
        masterHead
          ? "group/master-group relative flex h-8 shrink-0 list-none items-center gap-0.5"
          : "group/thread-group relative flex h-9 shrink-0 list-none items-center pt-1",
        !masterHead &&
          props.tint &&
          cn(
            "isolate before:absolute before:inset-x-0 before:top-1 before:bottom-0 before:-z-10 before:rounded-t-md",
            collapsed && "before:rounded-b-md",
            projectIconTintClassName(props.tint),
          ),
        dragging && "z-20 rounded-md bg-sidebar shadow-lg",
      )}
      style={{
        transform: props.contextDrag ? undefined : CSS.Translate.toString(transform),
        transition,
        visibility: !dragging && transform?.scaleY === 0 ? "hidden" : undefined,
      }}
      // React bubbles events from the portaled menu here; only the heading's own DOM counts.
      onPointerDown={(event) => {
        if (event.currentTarget.contains(event.target as Node)) listeners?.onPointerDown?.(event);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        if (!event.currentTarget.contains(event.target as Node)) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        // The keyboard menu key reports no pointer position.
        setMenuPoint(
          event.clientX === 0 && event.clientY === 0
            ? { x: bounds.left, y: bounds.bottom }
            : { x: event.clientX, y: event.clientY },
        );
        prepareMenu();
        setMenuOpen(true);
      }}
    >
      {masterHead ? (
        masterHead.isRenaming ? (
          <div className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md bg-sidebar-row-active px-1.5">
            {masterHead.childCount > 0 || masterHead.reserveToggleSlot ? (
              <span className="h-5 w-4 shrink-0" aria-hidden />
            ) : null}
            <BotIcon className="size-3.5 shrink-0 text-sidebar-muted-foreground" aria-hidden />
            <input
              type="text"
              autoFocus
              value={masterHead.renamingTitle}
              onChange={(event) => masterHead.onRenameTitleChange(event.target.value)}
              onBlur={masterHead.onCommitRename}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  masterHead.onCommitRename();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  masterHead.onCancelRename();
                }
              }}
              aria-label={gt`Rename Master session`}
              className="min-w-0 flex-1 bg-transparent text-xs font-medium text-sidebar-foreground outline-none"
            />
          </div>
        ) : (
          (() => {
            const showSettle = masterHead.canOneClickSettle && props.canSettle;
            return (
              <div
                role="button"
                tabIndex={0}
                data-sidebar-row={id}
                aria-label={masterHead.ariaLabel}
                aria-current={masterHead.isActive ? "page" : undefined}
                onClick={masterHead.onSelect}
                onDoubleClick={(event) => {
                  if (
                    !props.canEdit ||
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey ||
                    (event.target instanceof Element &&
                      event.target.closest("button, a, input") !== null)
                  ) {
                    return;
                  }
                  event.preventDefault();
                  masterHead.onRenameThread();
                }}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === "F2" && props.canEdit) {
                    event.preventDefault();
                    masterHead.onRenameThread();
                    return;
                  }
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  masterHead.onSelect();
                }}
                className={cn(
                  "group/master-row relative flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-xs font-medium outline-none select-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  masterHead.isActive
                    ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
                    : active
                      ? "text-sidebar-foreground hover:bg-sidebar-row-hover"
                      : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                )}
              >
                {masterHead.childCount > 0 ? (
                  <button
                    type="button"
                    data-testid={`sidebar-master-group-toggle-${group.id}`}
                    aria-expanded={!collapsed}
                    aria-label={
                      collapsed
                        ? gt`Expand ${{ name: masterHead.ariaLabel }}`
                        : gt`Collapse ${{ name: masterHead.ariaLabel }}`
                    }
                    onClick={(event) => {
                      event.stopPropagation();
                      props.onToggle();
                    }}
                    className="-ml-0.5 flex h-5 w-4 shrink-0 cursor-pointer items-center justify-center rounded text-icon-muted transition-colors hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <ChevronDownIcon
                      className={cn(
                        "size-3 shrink-0 transition-transform",
                        collapsed && "-rotate-90",
                      )}
                    />
                  </button>
                ) : masterHead.reserveToggleSlot ? (
                  <span className="-ml-0.5 h-5 w-4 shrink-0" aria-hidden />
                ) : null}
                <BotIcon
                  className={cn(
                    "size-3.5 shrink-0",
                    masterHead.statusBadge?.icon === "working"
                      ? "text-info-foreground"
                      : masterHead.isActive
                        ? "text-sidebar-foreground"
                        : "text-sidebar-muted-foreground",
                  )}
                  aria-hidden
                />
                <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate">
                  {masterHead.label}
                </span>
                {masterHead.statusBadge || showSettle ? (
                  <span className="group/master-status-slot ml-auto grid h-5 shrink-0 items-center justify-items-end [&>*]:col-start-1 [&>*]:row-start-1">
                    {masterHead.statusBadge ? (
                      <span
                        data-master-status-badge={masterHead.statusBadge.icon}
                        aria-label={masterHead.statusBadge.label}
                        className={cn(
                          "inline-flex shrink-0 items-center gap-1 text-2xs font-medium transition-opacity",
                          masterHead.statusBadge.className,
                          showSettle &&
                            "group-any-hover/master-row:pointer-events-none group-any-hover/master-row:opacity-0 group-has-[:focus-visible]/master-status-slot:pointer-events-none group-has-[:focus-visible]/master-status-slot:opacity-0",
                        )}
                      >
                        <TopStatusIcon icon={masterHead.statusBadge.icon} className="size-3" />
                        <span>{masterHead.statusBadge.label}</span>
                      </span>
                    ) : null}
                    {showSettle ? (
                      <SharedTooltipTrigger
                        side="right"
                        label={
                          masterHead.childCount > 0 ? <T>Settle group</T> : <T>Settle thread</T>
                        }
                        render={
                          <button
                            type="button"
                            data-testid={`sidebar-master-settle-${group.id}`}
                            aria-label={
                              masterHead.childCount > 0 ? gt`Settle group` : gt`Settle thread`
                            }
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              props.onSettle();
                            }}
                            className="pointer-events-none inline-flex h-5 cursor-pointer items-center gap-1 rounded px-1 text-2xs font-medium text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-any-hover/master-row:pointer-events-auto group-any-hover/master-row:opacity-100"
                          >
                            <CheckIcon className="size-3 shrink-0" aria-hidden />
                            <T>Settle</T>
                          </button>
                        }
                      />
                    ) : null}
                  </span>
                ) : null}
                {masterHead.childCount > 0 ? (
                  <span
                    data-master-child-count={masterHead.childCount}
                    className={cn(
                      "min-w-3.5 shrink-0 text-right text-2xs font-normal text-secondary-label tabular-nums",
                      !(masterHead.statusBadge || showSettle) && "ml-auto",
                    )}
                  >
                    {masterHead.childCount}
                  </span>
                ) : null}
              </div>
            );
          })()
        )
      ) : (
        <button
          type="button"
          data-sidebar-row={id}
          data-sidebar-parent={
            section === "active" || section === "pinned" ? undefined : `shelf:${section}`
          }
          aria-expanded={!collapsed}
          onClick={props.onToggle}
          className={cn(
            // The count ends where the rows' status icons end. A touch screen shows the menu button beside it.
            "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md ps-1.5 pe-2.5 any-pointer-coarse:pe-9 text-left text-sm font-medium outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            active
              ? "text-sidebar-foreground"
              : "text-sidebar-foreground/75 hover:text-sidebar-foreground",
          )}
        >
          <ChevronDownIcon
            className={cn("size-3 shrink-0 text-icon-muted", collapsed && "-rotate-90")}
          />
          {group.icon ? <ThreadGroupIcon icon={group.icon} className="size-4 shrink-0" /> : null}
          <SharedTooltipTrigger
            render={
              <span
                ref={(name) => {
                  if (name === null) return;
                  return observeResize(name, () =>
                    setCutOffName(name.scrollWidth > name.clientWidth ? group.name : null),
                  );
                }}
                className="min-w-0 flex-1 truncate"
                dir={textDirection(group.name)}
              />
            }
            label={group.name}
            align="start"
            disabled={cutOffName !== group.name || isDragging || menuOpen}
          >
            {group.name}
          </SharedTooltipTrigger>
          {sharedWake ? (
            <span className="flex shrink-0 items-center gap-1 text-xs font-normal text-info-foreground">
              <ClockIcon className="size-3" />
              <SnoozeWakeLabel snoozedUntil={sharedWake} />
            </span>
          ) : null}
          {pullRequestCount > 0 ? (
            <span className="flex shrink-0 items-center gap-0.5 text-xs font-normal text-secondary-label tabular-nums">
              <PullRequestGlyph.pullRequest aria-hidden className="size-3" />
              <span aria-hidden>{pullRequestLabel}</span>
              <span className="sr-only">{gt`Pull requests: ${{ count: pullRequestLabel }}`}</span>
            </span>
          ) : null}
          <span
            className={cn(
              "flex min-w-3 justify-center text-xs font-normal text-secondary-label tabular-nums not-any-pointer-coarse:group-has-[[data-sidebar-action-for]:focus-visible]/thread-group:opacity-0 not-any-pointer-coarse:group-any-hover/thread-group:opacity-0",
              menuOpen && "not-any-pointer-coarse:opacity-0",
            )}
          >
            {status ? (
              <>
                <TopStatusIcon
                  icon={status.icon}
                  className={status.icon === "waiting" ? "text-info-foreground" : status.className}
                />
                <span className="sr-only">{status.label}</span>
              </>
            ) : (
              <>
                {members.length}
                {props.outline.partial ? "+" : null}
              </>
            )}
          </span>
        </button>
      )}
      {masterHead ? (
        <Menu
          open={menuOpen}
          onOpenChange={(open) => {
            if (!open) setMenuPoint(null);
            setMenuOpen(open);
          }}
        >
          <MenuPopup
            align="start"
            sideOffset={0}
            {...(menuPoint
              ? {
                  anchor: {
                    getBoundingClientRect: () =>
                      DOMRect.fromRect({ x: menuPoint.x, y: menuPoint.y, width: 0, height: 0 }),
                  },
                }
              : {})}
          >
            <MenuItem disabled={!props.canEdit} onClick={masterHead.onRenameThread}>
              <PencilIcon />
              <T>Rename</T>
            </MenuItem>
            <MenuItem disabled={!props.canSettle} onClick={props.onSettle}>
              <CircleCheckIcon />
              {masterHead.childCount > 0 ? <T>Settle group</T> : <T>Settle</T>}
            </MenuItem>
            <MenuSub>
              <MenuSubTrigger
                disabled={
                  !props.canSettle || !members.every((t) => canSnooze(t, { now: snoozeGateNow }))
                }
              >
                <ClockIcon />
                {masterHead.childCount > 0 ? <T>Snooze group</T> : <T>Snooze</T>}
              </MenuSubTrigger>
              <MenuSubPopup>
                {presets.map((preset) => (
                  <MenuItem
                    key={preset.id}
                    onClick={() => {
                      const choice = pickSnoozePreset(
                        presets,
                        preset.id,
                        props.timestampFormat,
                        environmentId,
                        m,
                      );
                      if (choice) props.onSnooze(choice);
                    }}
                  >
                    {preset.label}
                    <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
                  </MenuItem>
                ))}
                {presets.length ? <MenuSeparator /> : null}
                <MenuItem
                  onClick={async () => {
                    const choice = await requestCustomSnooze();
                    if (choice) props.onSnooze(choice);
                  }}
                >
                  <T>Custom…</T>
                </MenuItem>
              </MenuSubPopup>
            </MenuSub>
            {masterHead.hasExplicitGroup && masterHead.childCount > 0 ? (
              <MenuItem disabled={!props.canEdit} onClick={() => props.onEdit("dissolve")}>
                <UngroupIcon />
                <T>Ungroup threads</T>
              </MenuItem>
            ) : null}
            <MenuSeparator />
            <MenuItem
              variant="destructive"
              disabled={!props.canEdit}
              onClick={masterHead.onDeleteThread}
            >
              <Trash2Icon />
              <T>Delete</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : (
        <Menu
          open={menuOpen}
          onOpenChange={(open) => {
            if (open) {
              setMenuPoint(null);
              prepareMenu();
            }
            setMenuOpen(open);
          }}
        >
          {/* Sits over the count, which hides while this shows. The open menu takes the hover. */}
          <span
            className={cn(
              "absolute top-1 right-0.5 bottom-0 flex items-center opacity-0 group-any-hover/thread-group:opacity-100 has-[:focus-visible]:opacity-100 any-pointer-coarse:opacity-100 sm:right-1",
              menuOpen && "opacity-100",
            )}
          >
            <MenuTrigger
              render={
                <Button
                  data-sidebar-action-for={id}
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Group actions for ${{ name: group.name }}`}
                />
              }
            >
              <EllipsisIcon />
            </MenuTrigger>
          </span>
          <MenuPopup
            align={menuPoint ? "start" : "end"}
            {...(menuPoint
              ? {
                  sideOffset: 0,
                  anchor: {
                    getBoundingClientRect: () =>
                      DOMRect.fromRect({ x: menuPoint.x, y: menuPoint.y, width: 0, height: 0 }),
                  },
                }
              : {})}
          >
            {destinations.length > 1 ? (
              <MenuSub>
                <MenuSubTrigger>
                  <SquarePenIcon />
                  <T>New thread in group</T>
                </MenuSubTrigger>
                <MenuSubPopup>
                  {destinations.map(({ projectRef, projectLabel, environmentLabel }) => (
                    <MenuItem
                      key={`${projectRef.environmentId}:${projectRef.projectId}`}
                      onClick={() => props.onNewThread(projectRef)}
                    >
                      {projectLabel}
                      {environmentLabel ? (
                        <MenuItemDetail>{environmentLabel}</MenuItemDetail>
                      ) : null}
                    </MenuItem>
                  ))}
                </MenuSubPopup>
              </MenuSub>
            ) : (
              <MenuItem
                disabled={destinations.length === 0}
                onClick={() => {
                  const [destination] = destinations;
                  if (destination) props.onNewThread(destination.projectRef);
                }}
              >
                <SquarePenIcon />
                <T>New thread in group</T>
              </MenuItem>
            )}
            <MenuSeparator />
            {pinnable ? (
              <MenuItem disabled={!props.canPin} onClick={() => props.onPin(id)}>
                {section === "pinned" ? <PinOffIcon /> : <PinIcon />}
                {section === "pinned" ? <T>Unpin group</T> : <T>Pin group</T>}
              </MenuItem>
            ) : null}
            <MenuItem disabled={!props.canSettle} onClick={props.onSettle}>
              {settled ? <Undo2Icon /> : <CircleCheckIcon />}
              {settled ? <T>Reopen group</T> : <T>Settle group</T>}
            </MenuItem>
            {snoozed ? (
              <MenuItem disabled={!props.canSettle} onClick={props.onWake}>
                <AlarmClockOffIcon />
                <T>Wake group</T>
              </MenuItem>
            ) : (
              <MenuSub>
                <MenuSubTrigger
                  disabled={
                    !props.canSettle || !members.every((t) => canSnooze(t, { now: snoozeGateNow }))
                  }
                >
                  <ClockIcon />
                  <T>Snooze group</T>
                </MenuSubTrigger>
                <MenuSubPopup>
                  {presets.map((preset) => (
                    <MenuItem
                      key={preset.id}
                      onClick={() => {
                        const choice = pickSnoozePreset(
                          presets,
                          preset.id,
                          props.timestampFormat,
                          environmentId,
                          m,
                        );
                        if (choice) props.onSnooze(choice);
                      }}
                    >
                      {preset.label}
                      <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
                    </MenuItem>
                  ))}
                  {presets.length ? <MenuSeparator /> : null}
                  <MenuItem
                    onClick={async () => {
                      const choice = await requestCustomSnooze();
                      if (choice) props.onSnooze(choice);
                    }}
                  >
                    <T>Custom…</T>
                  </MenuItem>
                </MenuSubPopup>
              </MenuSub>
            )}
            <MenuSeparator />
            <MenuItem disabled={!props.canEdit} onClick={() => props.onEdit("rename")}>
              <PencilIcon />
              <T>Edit group</T>
            </MenuItem>
            <MenuItem disabled={!props.canEdit} onClick={() => props.onEdit("dissolve")}>
              <UngroupIcon />
              <T>Ungroup threads</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      )}
      {props.trailingSlot}
    </li>
  );
}
