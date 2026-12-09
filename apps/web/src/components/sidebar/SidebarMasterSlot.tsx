import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { T, useGT } from "gt-react";
import { BotIcon, PlusIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { hasUnseenCompletion } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface SidebarMasterSlotProps {
  readonly masterWorkspaceRoot: string | null;
  readonly masterThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly isMasterRouteActive: boolean;
  readonly isOpening: boolean;
  readonly onOpenMaster: () => void;
  readonly onNewMaster: () => void;
}

export function SidebarMasterSlot({
  masterWorkspaceRoot,
  masterThreads,
  isMasterRouteActive,
  isOpening,
  onOpenMaster,
  onNewMaster,
}: SidebarMasterSlotProps) {
  const gt = useGT();

  const anyMasterWorking = masterThreads.some((thread) => isThreadWorking(thread));
  const anyMasterUnread =
    !isMasterRouteActive && masterThreads.some((thread) => hasUnseenCompletion(thread));

  const masterButton = (
    <button
      type="button"
      data-testid="sidebar-master-slot"
      disabled={isOpening}
      onClick={onOpenMaster}
      className={cn(
        "flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium transition-colors",
        isMasterRouteActive
          ? "bg-sidebar-row-active text-sidebar-foreground"
          : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
      )}
    >
      <BotIcon
        className={cn(
          "size-3.5 shrink-0",
          anyMasterWorking ? "text-primary" : "text-sidebar-muted-foreground",
        )}
        aria-hidden
      />
      <span className="min-w-0 flex-1 truncate">{gt`Master`}</span>
      {anyMasterWorking ? (
        <span className="shrink-0 text-2xs text-primary">
          <T>Working</T>
        </span>
      ) : anyMasterUnread ? (
        <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-label={gt`Unread`} />
      ) : null}
    </button>
  );

  return (
    <div className="mt-1.5 flex items-center gap-1">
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
    </div>
  );
}
