import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { useGT } from "gt-react";
import {
  AlarmClockIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
  UnplugIcon,
  UserRoundIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";

export const TOP_STATUS_ICONS = {
  connection: UnplugIcon,
  working: CircleDashedIcon,
  waiting: CircleDotDashedIcon,
  input: MessageCircleQuestionIcon,
  request: UserRoundIcon,
  approval: ShieldQuestionIcon,
  failed: CircleAlertIcon,
  done: CircleCheckIcon,
  woke: AlarmClockIcon,
} as const;

export type SidebarTopStatusIcon = keyof typeof TOP_STATUS_ICONS;

export interface SidebarTopStatusBadge {
  readonly label: string;
  readonly icon: SidebarTopStatusIcon;
  readonly className: string;
}

export function TopStatusIcon(props: { icon: SidebarTopStatusIcon; className: string }) {
  const Icon = TOP_STATUS_ICONS[props.icon];
  return <Icon aria-hidden className={cn("shrink-0", props.className)} />;
}

export function resolveSidebarTopStatus(
  input: {
    readonly status: ThreadListStatus;
    readonly isUnread: boolean;
    readonly isWoke: boolean;
    readonly goalActive?: boolean | undefined;
  },
  gt: ReturnType<typeof useGT>,
): SidebarTopStatusBadge | null {
  const { status, isUnread, isWoke, goalActive } = input;
  if (status === "connecting" || status === "reconnecting" || status === "offline") {
    return {
      label:
        status === "connecting"
          ? gt`Connecting`
          : status === "reconnecting"
            ? gt`Reconnecting`
            : gt`Offline`,
      icon: "connection",
      className: "text-muted-foreground",
    };
  }
  if (status === "preparing" || status === "working") {
    return {
      label:
        status === "preparing"
          ? gt`Setting up`
          : goalActive
            ? gt({ context: "thread status: working on a goal" })`Goal`
            : gt({ context: "thread status" })`Working`,
      icon: "working",
      className: "text-info-foreground",
    };
  }
  if (status === "background") {
    return {
      label: gt({ context: "thread status" })`Running in background`,
      icon: "waiting",
      className: "text-muted-foreground",
    };
  }
  if (status === "waiting") {
    return {
      label: gt({ context: "thread status" })`Waiting`,
      icon: "waiting",
      className: "text-muted-foreground",
    };
  }
  if (status === "approval") {
    return {
      label: gt({ context: "thread status: needs approval" })`Approval`,
      icon: "approval",
      className: "text-warning-foreground",
    };
  }
  if (status === "input") {
    return {
      label: gt({ context: "thread status: needs user input" })`Input`,
      icon: "input",
      className: "text-indigo-600 dark:text-indigo-300",
    };
  }
  if (status === "request") {
    return {
      label: gt({ context: "thread status: guest request" })`Request`,
      icon: "request",
      className: "text-guest-foreground",
    };
  }
  if (status === "limited") {
    return {
      label: gt({ context: "thread status: usage limited" })`Limited`,
      icon: "failed",
      className: "text-warning-foreground",
    };
  }
  if (status === "failed") {
    return {
      label: gt({ context: "thread status" })`Failed`,
      icon: "failed",
      className: "text-error-foreground",
    };
  }
  if (isWoke) {
    return {
      label: gt({ context: "thread status: woke from snooze" })`Woke`,
      icon: "woke",
      className: "text-warning-foreground",
    };
  }
  if (isUnread) {
    return {
      label: gt({ context: "thread status" })`Done`,
      icon: "done",
      className: "text-success-foreground",
    };
  }
  return null;
}

const STATUS_PRIORITY: Readonly<Record<ThreadListStatus, number>> = {
  approval: 9,
  action: 8,
  input: 8,
  request: 7,
  preparing: 6,
  working: 6,
  background: 5,
  waiting: 5,
  limited: 4,
  failed: 4,
  connecting: 3,
  reconnecting: 3,
  offline: 2,
  ready: 0,
};

function resolveMemberStatusCandidate(
  thread: EnvironmentThreadShell,
  localLastVisitedByKey: Readonly<Record<string, string | undefined>>,
  activeThreadKey: string | null,
  gt: ReturnType<typeof useGT>,
): { readonly priority: number; readonly badge: SidebarTopStatusBadge } | null {
  const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const lastVisitedAt = resolveThreadLastVisitedAt(
    thread.lastVisitedAt,
    localLastVisitedByKey[key],
  );
  const statusInput: ThreadListRowStatusInput = { ...thread, lastVisitedAt };
  const status = resolveThreadListRowStatus(statusInput);
  const isUnread = key !== activeThreadKey && hasUnseenCompletion(statusInput);
  const badge = resolveSidebarTopStatus(
    {
      status,
      isUnread,
      isWoke: false,
      goalActive: thread.goal?.status === "active",
    },
    gt,
  );
  if (badge === null) return null;
  return {
    priority: status === "ready" && isUnread ? 1 : STATUS_PRIORITY[status],
    badge,
  };
}

/**
 * Resolves the canonical status badge for a Master group header. When collapsed, rolls up the
 * highest-priority status across the Master thread and its derived children; when expanded,
 * reflects the Master thread's own status.
 */
export function resolveMasterGroupTopStatus(
  input: {
    readonly master: EnvironmentThreadShell;
    readonly children: ReadonlyArray<EnvironmentThreadShell>;
    readonly collapsed: boolean;
    readonly activeThreadKey: string | null;
    readonly localLastVisitedByKey: Readonly<Record<string, string | undefined>>;
  },
  gt: ReturnType<typeof useGT>,
): SidebarTopStatusBadge | null {
  const candidates = input.collapsed ? [input.master, ...input.children] : [input.master];
  let best: { readonly priority: number; readonly badge: SidebarTopStatusBadge } | null = null;
  for (const member of candidates) {
    const candidate = resolveMemberStatusCandidate(
      member,
      input.localLastVisitedByKey,
      input.activeThreadKey,
      gt,
    );
    if (candidate !== null && (best === null || candidate.priority > best.priority)) {
      best = candidate;
    }
  }
  return best?.badge ?? null;
}

/** Returns true when a thread is currently running or awaiting user approval/input/plan review. */
export function isMasterMemberActive(thread: EnvironmentThreadShell): boolean {
  if (isThreadWorking(thread)) return true;
  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    (thread.pendingGuestMessageCount ?? 0) > 0
  ) {
    return true;
  }
  if (thread.interactionMode === "plan" && thread.hasActionableProposedPlan) {
    return true;
  }
  const runtimeStatus = thread.runtime?.status;
  return (
    runtimeStatus === "preparing" ||
    runtimeStatus === "queued" ||
    runtimeStatus === "starting" ||
    runtimeStatus === "running" ||
    runtimeStatus === "waiting" ||
    runtimeStatus === "idle"
  );
}

/** Returns true when every thread in a Master group (Master + derived children) has finished all activity. */
export function isMasterGroupFinished(members: ReadonlyArray<EnvironmentThreadShell>): boolean {
  return members.length > 0 && members.every((member) => !isMasterMemberActive(member));
}
