import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  MasterChangeFileDiff,
  MasterChangeHistoryEntry,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  BotIcon,
  BrainIcon,
  FileTextIcon,
  MoonIcon,
  PlusIcon,
  ShieldIcon,
  WorkflowIcon,
  type LucideIcon,
} from "lucide-react";
import { memo, type ReactNode } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useRightPanelStore, type MasterBrainTarget } from "~/rightPanelStore";
import { useThreadRelationshipShells } from "~/state/entities";
import { useEnvironmentMasterCatalog, useEnvironmentMasterChangeHistory } from "~/state/master";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { DiffStatLabel } from "../chat/DiffStatLabel";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { ThreadRelationshipsPanel } from "../chat/ThreadRelationshipsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const MAX_CHANGE_PILLS = 5;
const MAX_CATALOG_ROWS = 4;

interface RecentChangePill {
  readonly changeId: string;
  readonly entry: MasterChangeHistoryEntry;
  readonly file: MasterChangeFileDiff;
  readonly shortLabel: string;
}

interface CatalogCardItem {
  readonly slug: string;
  readonly relativePath: string;
  readonly name: string;
  readonly badge?: ReactNode;
}

function shortChangePathLabel(relativePath: string): string {
  const normalized = relativePath.replaceAll("\\", "/");
  return normalized.startsWith("memory/") ? normalized.slice("memory/".length) : normalized;
}

function MasterCatalogCardSection(props: {
  readonly headingId: string;
  readonly title: string;
  readonly separated?: boolean;
  readonly section: "subagents" | "workflows";
  readonly icon: LucideIcon;
  readonly items: ReadonlyArray<CatalogCardItem>;
  readonly newAriaLabel: string;
  readonly newTooltip: ReactNode;
  readonly emptyLabel: ReactNode;
  readonly onOpenMasterInspector: (target?: MasterBrainTarget) => void;
}) {
  const Icon = props.icon;
  const visible = props.items.slice(0, MAX_CATALOG_ROWS);
  const hiddenCount = Math.max(0, props.items.length - visible.length);

  return (
    <ThreadDetailsSection
      headingId={props.headingId}
      title={props.title}
      {...(props.separated === undefined ? {} : { separated: props.separated })}
      actions={
        <>
          <span className="font-mono text-2xs tabular-nums text-muted-foreground">
            {props.items.length}
          </span>
          <SharedTooltipTrigger
            side="left"
            label={props.newTooltip}
            render={
              <ThreadDetailsControl
                part="icon"
                tone="muted"
                aria-label={props.newAriaLabel}
                onClick={() =>
                  props.onOpenMasterInspector({
                    section: props.section,
                    filePath: "__new__",
                  })
                }
              >
                <PlusIcon className="size-3.5" aria-hidden />
              </ThreadDetailsControl>
            }
          />
        </>
      }
    >
      <div className="flex flex-col">
        {visible.length > 0 ? (
          <>
            {visible.map((item) => (
              <ThreadDetailsControl
                key={item.slug}
                onClick={() =>
                  props.onOpenMasterInspector({
                    section: props.section,
                    filePath: item.relativePath,
                  })
                }
              >
                <Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                  {item.name}
                </span>
                {item.badge}
              </ThreadDetailsControl>
            ))}
            {hiddenCount > 0 ? (
              <ThreadDetailsControl
                onClick={() => props.onOpenMasterInspector({ section: props.section })}
              >
                <span className="text-xs text-muted-foreground">
                  <T>
                    +<Var>{hiddenCount}</Var> more
                  </T>
                </span>
              </ThreadDetailsControl>
            ) : null}
          </>
        ) : (
          <ThreadDetailsControl
            onClick={() => props.onOpenMasterInspector({ section: props.section })}
          >
            <Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-muted-foreground",
                THREAD_DETAILS_PANEL_LABEL_CLASS,
              )}
            >
              {props.emptyLabel}
            </span>
          </ThreadDetailsControl>
        )}
      </div>
    </ThreadDetailsSection>
  );
}

export const MasterDetailsCards = memo(function MasterDetailsCards(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenMasterInspector: (target?: MasterBrainTarget) => void;
  readonly onTriggerMasterDream: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const masterThreadRef = scopeThreadRef(props.environmentId, props.threadId);
  const relationshipShells = useThreadRelationshipShells(masterThreadRef);
  const { entries: changeHistory } = useEnvironmentMasterChangeHistory(props.environmentId);
  const { subagents, workflows } = useEnvironmentMasterCatalog(props.environmentId);

  const dreamThreads = relationshipShells
    .filter(
      (shell) =>
        shell.lineage.parentThreadId === props.threadId && shell.lineage.sideChatKind === "dream",
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    );
  const latestDreamThread = dreamThreads[0] ?? null;

  const recentPills: Array<RecentChangePill> = [];
  const seenPaths = new Set<string>();
  for (const entry of changeHistory) {
    for (const file of entry.files) {
      if (recentPills.length >= MAX_CHANGE_PILLS) break;
      const dedupeKey = `${entry.id}:${file.path}`;
      if (seenPaths.has(dedupeKey)) continue;
      seenPaths.add(dedupeKey);
      recentPills.push({
        changeId: entry.id,
        entry,
        file,
        shortLabel: shortChangePathLabel(file.path),
      });
    }
    if (recentPills.length >= MAX_CHANGE_PILLS) break;
  }

  const latestDreamEntry = changeHistory.find((entry) => entry.kind === "dream") ?? null;

  const openDreamThread = (dreamThreadId: ThreadId) => {
    useRightPanelStore.getState().openThread(masterThreadRef, dreamThreadId);
  };

  const quickActions: ReadonlyArray<{
    readonly id: string;
    readonly icon: LucideIcon;
    readonly ariaLabel: string;
    readonly tooltip: ReactNode;
    readonly onClick: () => void;
  }> = [
    {
      id: "constitution",
      icon: ShieldIcon,
      ariaLabel: gt`Constitution`,
      tooltip: <T>Constitution</T>,
      onClick: () => props.onOpenMasterInspector({ section: "constitution" }),
    },
    {
      id: "principles",
      icon: FileTextIcon,
      ariaLabel: gt`Rules & principles`,
      tooltip: <T>Rules & principles</T>,
      onClick: () => props.onOpenMasterInspector({ section: "principles" }),
    },
    {
      id: "memory",
      icon: BrainIcon,
      ariaLabel: gt`Master memory`,
      tooltip: <T context="Master assistant memory">Memory</T>,
      onClick: () => props.onOpenMasterInspector({ section: "memory" }),
    },
    {
      id: "dream",
      icon: MoonIcon,
      ariaLabel: gt`Run Dream consolidation`,
      tooltip: <T>Run Dream consolidation</T>,
      onClick: props.onTriggerMasterDream,
    },
  ];

  return (
    <>
      <div className="dropdown-glass isolate contain-paint overflow-hidden rounded-2xl">
        <ThreadDetailsSection
          headingId="master-details-dream"
          title={gt`Memory & Dream`}
          separated={false}
          actions={
            latestDreamEntry ? (
              <span className="font-mono text-3xs tabular-nums text-muted-foreground">
                {formatDayAwareTimestamp(
                  latestDreamEntry.createdAt,
                  timestampFormat,
                  undefined,
                  undefined,
                  messages,
                )}
              </span>
            ) : null
          }
        >
          <div className="flex flex-col gap-1">
            {latestDreamThread ? (
              <ThreadDetailsControl onClick={() => openDreamThread(latestDreamThread.id)}>
                <MoonIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                  {latestDreamThread.title}
                </span>
                {latestDreamThread.status === "running" ||
                latestDreamThread.status === "starting" ||
                latestDreamThread.status === "preparing" ? (
                  <span className="size-1.5 shrink-0 rounded-full bg-primary" />
                ) : null}
              </ThreadDetailsControl>
            ) : latestDreamEntry?.threadId ? (
              <ThreadDetailsControl onClick={() => openDreamThread(latestDreamEntry.threadId!)}>
                <MoonIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                  <T>Dream consolidation</T>
                </span>
              </ThreadDetailsControl>
            ) : null}

            {recentPills.length > 0 ? (
              <div className="flex flex-wrap gap-1 px-1.5 pt-0.5 pb-1">
                {recentPills.map((pill) => (
                  <button
                    key={`${pill.changeId}:${pill.file.path}`}
                    type="button"
                    onClick={() =>
                      props.onOpenMasterInspector({
                        section: "diff",
                        changeId: pill.changeId,
                        filePath: pill.file.path,
                      })
                    }
                    className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-muted/45 px-2 py-0.5 text-2xs font-medium text-foreground/85 transition-colors hover:bg-muted/85"
                    aria-label={pill.file.path}
                  >
                    <span className="min-w-0 truncate font-mono">{pill.shortLabel}</span>
                    <DiffStatLabel
                      additions={pill.file.additions}
                      deletions={pill.file.deletions}
                      layout="inline"
                      hideZero
                      className="shrink-0"
                    />
                  </button>
                ))}
              </div>
            ) : !latestDreamThread && !latestDreamEntry?.threadId ? (
              <div className="px-2.5 py-1 text-xs text-muted-foreground">
                <T>No recent memory changes</T>
              </div>
            ) : null}
          </div>
        </ThreadDetailsSection>

        <ThreadRelationshipsPanel
          environmentId={props.environmentId}
          threadId={props.threadId}
          showLineage
          showSideChats={false}
        />

        <div className="border-t border-border/65 px-2 py-1.5">
          <div className="grid grid-cols-4 gap-1">
            {quickActions.map((action) => {
              const Icon = action.icon;
              return (
                <SharedTooltipTrigger
                  key={action.id}
                  side="bottom"
                  label={action.tooltip}
                  render={
                    <button
                      type="button"
                      aria-label={action.ariaLabel}
                      onClick={action.onClick}
                      className="flex h-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.08]"
                    >
                      <Icon className="size-3.5" aria-hidden />
                    </button>
                  }
                />
              );
            })}
          </div>
        </div>
      </div>

      <div className="dropdown-glass isolate contain-paint overflow-hidden rounded-2xl">
        <MasterCatalogCardSection
          headingId="master-details-subagents"
          title={gt`Custom agents`}
          separated={false}
          section="subagents"
          icon={BotIcon}
          items={subagents.map((agent) => ({
            slug: agent.slug,
            relativePath: agent.relativePath,
            name: agent.name,
            badge: agent.readOnly ? (
              <span className="shrink-0 text-3xs text-muted-foreground">
                <T>RO</T>
              </span>
            ) : null,
          }))}
          newAriaLabel={gt`New custom agent`}
          newTooltip={<T>New custom agent</T>}
          emptyLabel={<T>No custom agents</T>}
          onOpenMasterInspector={props.onOpenMasterInspector}
        />

        <MasterCatalogCardSection
          headingId="master-details-workflows"
          title={gt`Workflows`}
          section="workflows"
          icon={WorkflowIcon}
          items={workflows.map((workflow) => ({
            slug: workflow.slug,
            relativePath: workflow.relativePath,
            name: workflow.name,
          }))}
          newAriaLabel={gt`New workflow`}
          newTooltip={<T>New workflow</T>}
          emptyLabel={<T>No workflows</T>}
          onOpenMasterInspector={props.onOpenMasterInspector}
        />
      </div>
    </>
  );
});
