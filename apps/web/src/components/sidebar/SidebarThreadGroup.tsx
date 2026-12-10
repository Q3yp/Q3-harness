import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  groupDifferences,
  threadGroups,
  type GroupDifferences,
} from "@t3tools/client-runtime/state/thread-groups";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import * as Schema from "effect/Schema";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "../Sidebar.snooze";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import type { ScopedProjectRef, ThreadGroup } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  AlarmClockOffIcon,
  BotIcon,
  CheckIcon,
  ClockIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  EllipsisIcon,
  ListTreeIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  SquarePenIcon,
  Trash2Icon,
  Undo2Icon,
  UngroupIcon,
} from "lucide-react";
import { cn } from "~/lib/utils";
import {
  animateSidebarLayoutChanges,
  resolveSidebarFolderDot,
  type SidebarSection,
  type ThreadGroupDestination,
} from "../Sidebar.logic";
import {
  SIDEBAR_GROUP_DRAG_OFFSET,
  SIDEBAR_SORTABLE_DRAG_DISABLED,
  SIDEBAR_SORTABLE_DRAG_ENABLED,
} from "./SidebarThreadRow";
import { TopStatusIcon, type SidebarTopStatusBadge } from "./sidebarThreadStatus";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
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
  readonly differences: GroupDifferences;
  readonly active: boolean;
  readonly collapsed: boolean;
  readonly sharedWakeAt: string | null;
}

type Outline = SidebarThreadGroupOutline;

/** The group of a heading's row id. Undefined for a thread row. */
export const outlineGroupId = (rowId: string) => /^group:[a-z]+:(.+)$/.exec(rowId)?.[1];
/** The section a heading's row id lists in. */
export const outlineSection = (rowId: string) => /^group:([a-z]+):/.exec(rowId)?.[1];

// One outline for each group in each section. `collapsed` holds group ids.
function sidebarOutlines(
  sections: ReadonlyArray<readonly [SidebarSection, readonly Thread[]]>,
  collapsed: ReadonlySet<string>,
  activeKey: string | null,
  projects: ReadonlyMap<string, string>,
  settledThreads: readonly Thread[],
) {
  const result = new Map<string, Outline>();
  const settledGroups = threadGroups(settledThreads);
  const projectKey = (t: Thread) => {
    const key = `${t.environmentId}:${t.projectId}`;
    return projects.get(key) ?? key;
  };
  for (const [section, threads] of sections) {
    for (const [groupId, members] of threadGroups(threads)) {
      const keys = members.map((t) => scopedThreadKey(scopeThreadRef(t.environmentId, t.id)));
      const id = `group:${section}:${groupId}`;
      const outline = {
        id,
        group: members[0]!.group!,
        section,
        members,
        partial:
          section === "settled" && (settledGroups.get(groupId)?.length ?? 0) > members.length,
        active: activeKey !== null && keys.includes(activeKey),
        collapsed: collapsed.has(groupId),
        differences: groupDifferences(members, projectKey),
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
  /** The logical project of each `environmentId:projectId`. */
  readonly projects: ReadonlyMap<string, string>;
  /** Every loaded settled thread, to tell a group the Settled page shows in part. */
  readonly settledThreads: readonly Thread[];
}) {
  const { routeKey, threadKeys } = input;
  const [stored, setStored] = useLocalStorage(
    COLLAPSED_GROUPS_KEY,
    NO_COLLAPSED_GROUPS,
    CollapsedGroupIds,
  );
  // Opening a thread in a collapsed group shows the group and keeps the saved choice.
  const [revealedGroupId, setRevealedGroupId] = useState<string | null>(null);
  const collapsed = new Set(stored.filter((id) => id !== revealedGroupId));
  const toggleGroup = (groupId: string) => {
    if (collapsed.has(groupId)) {
      setStored((ids) => ids.filter((id) => id !== groupId));
    } else if (revealedGroupId === groupId && stored.includes(groupId)) {
      setRevealedGroupId(null);
    } else {
      // The list can hide a group's threads, so ids it does not show stay saved. The cap bounds storage.
      setStored((ids) => [...ids, groupId].slice(-MAX_COLLAPSED_GROUPS));
    }
  };
  const outlines = sidebarOutlines(
    input.sections,
    collapsed,
    routeKey,
    input.projects,
    input.settledThreads,
  );
  // The route can arrive before its thread loads, so it stays pending until its row is listed.
  const [previousRoute, setPreviousRoute] = useState<string | null>(null);
  if (previousRoute !== routeKey) {
    const outline = routeKey ? outlines.get(routeKey) : null;
    if (outline?.collapsed) setRevealedGroupId(outline.group.id);
    if (routeKey === null || outline || threadKeys.includes(routeKey)) setPreviousRoute(routeKey);
  }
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
    orderedThreadKeys:
      collapsed.size === 0
        ? threadKeys
        : // The open thread stays, so settling it still finds the thread after it.
          threadKeys.filter((key) => key === routeKey || !outlines.get(key)?.collapsed),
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
  snoozeNow: string;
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
  const prepareMenu = () => {
    if (masterHead === undefined) {
      setDestinations(props.newThreadDestinations());
    }
    if (!snoozed)
      setPresets(resolveSnoozePresets(new Date(), props.timestampFormat, environmentId, m));
  };
  const sharedWake = props.outline.sharedWakeAt
    ? snoozeWakeLabel(props.outline.sharedWakeAt, { now: props.snoozeNow }, m)
    : null;
  const dot = masterHead === undefined && collapsed ? resolveSidebarFolderDot(members) : null;
  const { listeners, node, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled: props.draggable ? SIDEBAR_SORTABLE_DRAG_ENABLED : SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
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
  const dotBadge = dot ? (
    <span
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        dot === "attention"
          ? "bg-warning"
          : dot === "failed"
            ? "bg-error"
            : dot === "unread"
              ? "bg-success"
              : "bg-info",
      )}
    />
  ) : null;
  return (
    <li
      ref={setNodeRef}
      // The gap above is padding: the drag preview sums row heights and ignores margins.
      className={cn(
        masterHead
          ? "group/master-group flex h-8 shrink-0 list-none items-center gap-0.5"
          : "flex h-9 shrink-0 list-none items-center gap-1 pt-1",
        dragging && "relative z-20 rounded-md bg-sidebar shadow-lg",
      )}
      style={{
        transform: props.contextDrag ? undefined : CSS.Translate.toString(transform),
        transition,
        visibility: !dragging && transform?.scaleY === 0 ? "hidden" : undefined,
      }}
      {...listeners}
      onContextMenu={(event) => {
        event.preventDefault();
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
                      ? "text-thread-group hover:bg-sidebar-row-hover"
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
            "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left text-sm font-medium outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            active ? "text-thread-group" : "text-sidebar-foreground",
          )}
        >
          <ChevronDownIcon
            className={cn("size-3 shrink-0 text-icon-muted", collapsed && "-rotate-90")}
          />
          <ListTreeIcon className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{group.name}</span>
          {dotBadge}
          {sharedWake ? (
            <span className="flex shrink-0 items-center gap-1 text-xs font-normal text-info-foreground">
              <ClockIcon className="size-3" />
              {sharedWake}
            </span>
          ) : null}
          <span className="text-xs font-normal text-secondary-label tabular-nums">
            {members.length}
            {props.outline.partial ? "+" : null}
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
                  !props.canSettle || !members.every((t) => canSnooze(t, { now: props.snoozeNow }))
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
        <span className="shrink-0">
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
                      !props.canSettle ||
                      !members.every((t) => canSnooze(t, { now: props.snoozeNow }))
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
                <T>Rename group</T>
              </MenuItem>
              <MenuItem disabled={!props.canEdit} onClick={() => props.onEdit("dissolve")}>
                <UngroupIcon />
                <T>Ungroup threads</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </span>
      )}
      {props.trailingSlot}
    </li>
  );
}
