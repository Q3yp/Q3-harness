import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
import { memo, useState, type ReactNode } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useRightPanelStore, type MasterBrainTarget } from "~/rightPanelStore";
import { useMasterProjectDreamShells, useProjects } from "~/state/entities";
import { useEnvironmentMasterCatalog, useEnvironmentMasterChangeHistory } from "~/state/master";
import { formatDateTimeTimestamp, formatShortTimestamp } from "~/timestampFormat";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { ThreadRelationshipsPanel } from "../chat/ThreadRelationshipsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  filterChangeHistoryForBucket,
  resolveBucketUnreadState,
  selectBucketLastViewedWindow,
  selectBucketSeenAtMs,
  useMasterChangeBadgeStore,
  type MasterChangeBadgeBucket,
} from "./masterChangeBadgeStore";
import { deriveMasterDreamSessions } from "./masterDreamSessions";

const MAX_CATALOG_ROWS = 4;
const MAX_DREAM_SESSIONS_VISIBLE = 5;

interface CatalogCardItem {
  readonly slug: string;
  readonly relativePath: string;
  readonly name: string;
  readonly badge?: ReactNode;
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
  readonly isServerThread: boolean;
  readonly onOpenMasterInspector: (target?: MasterBrainTarget) => void;
  readonly onTriggerMasterDream: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const masterThreadRef = scopeThreadRef(props.environmentId, props.threadId);
  const projects = useProjects();
  const masterProjectId =
    projects.find(
      (project) => project.environmentId === props.environmentId && project.isMaster === true,
    )?.id ?? null;
  const dreamShells = useMasterProjectDreamShells(props.environmentId, masterProjectId);
  const { entries: changeHistory } = useEnvironmentMasterChangeHistory(props.environmentId);
  const { subagents, workflows } = useEnvironmentMasterCatalog(props.environmentId);

  const constitutionSeenAt = useMasterChangeBadgeStore((state) =>
    selectBucketSeenAtMs(state, props.environmentId, "constitution"),
  );
  const principlesSeenAt = useMasterChangeBadgeStore((state) =>
    selectBucketSeenAtMs(state, props.environmentId, "principles"),
  );
  const memorySeenAt = useMasterChangeBadgeStore((state) =>
    selectBucketSeenAtMs(state, props.environmentId, "memory"),
  );
  const dreamSeenAt = useMasterChangeBadgeStore((state) =>
    selectBucketSeenAtMs(state, props.environmentId, "dream"),
  );
  const markBucketSeen = useMasterChangeBadgeStore((state) => state.markSeen);

  const unreadByBucket = {
    constitution: resolveBucketUnreadState(changeHistory, "constitution", constitutionSeenAt),
    principles: resolveBucketUnreadState(changeHistory, "principles", principlesSeenAt),
    memory: resolveBucketUnreadState(changeHistory, "memory", memorySeenAt),
    dream: resolveBucketUnreadState(changeHistory, "dream", dreamSeenAt),
  } as const;

  const [dreamSessionsExpanded, setDreamSessionsExpanded] = useState(false);

  const dreamSessions = deriveMasterDreamSessions({
    dreamShells,
    changeHistory,
    fallbackTitle: gt`Dream consolidation`,
  });
  const hasOverflowDreamSessions = dreamSessions.length > MAX_DREAM_SESSIONS_VISIBLE;
  const visibleDreamSessions = dreamSessionsExpanded
    ? dreamSessions
    : dreamSessions.slice(0, MAX_DREAM_SESSIONS_VISIBLE);
  const hiddenDreamSessionCount = Math.max(0, dreamSessions.length - MAX_DREAM_SESSIONS_VISIBLE);
  const dreamChanges = filterChangeHistoryForBucket(changeHistory, "dream");
  const latestDreamChange = unreadByBucket.dream.latestEntry ?? dreamChanges[0] ?? null;

  const openDreamThread = (dreamThreadId: ThreadId) => {
    useRightPanelStore.getState().openThread(masterThreadRef, dreamThreadId);
  };

  const openFooterBucket = (bucket: MasterChangeBadgeBucket) => {
    if (bucket === "dream") {
      const unread = unreadByBucket.dream;
      if (unread.hasUnread && unread.latestEntry !== null) {
        const diffWindow = markBucketSeen(props.environmentId, "dream", unread.latestAtMs);
        props.onOpenMasterInspector({
          section: "dream",
          showChanges: true,
          ...(diffWindow !== null ? { diffWindow } : {}),
        });
        return;
      }
      if (latestDreamChange !== null) {
        const lastWindow = selectBucketLastViewedWindow(
          useMasterChangeBadgeStore.getState(),
          props.environmentId,
          "dream",
        );
        props.onOpenMasterInspector({
          section: "dream",
          showChanges: true,
          ...(lastWindow !== null ? { diffWindow: lastWindow } : {}),
        });
        return;
      }
      props.onTriggerMasterDream();
      return;
    }

    const unread = unreadByBucket[bucket];
    if (unread.hasUnread && unread.latestEntry !== null) {
      const diffWindow = markBucketSeen(props.environmentId, bucket, unread.latestAtMs);
      props.onOpenMasterInspector({
        section: bucket,
        showChanges: true,
        ...(diffWindow !== null ? { diffWindow } : {}),
      });
      return;
    }
    props.onOpenMasterInspector({ section: bucket });
  };

  const quickActions: ReadonlyArray<{
    readonly id: MasterChangeBadgeBucket;
    readonly icon: LucideIcon;
    readonly ariaLabel: string;
    readonly tooltip: ReactNode;
    readonly hasUnread: boolean;
    readonly onClick: () => void;
  }> = [
    {
      id: "constitution",
      icon: ShieldIcon,
      ariaLabel: unreadByBucket.constitution.hasUnread
        ? gt`Constitution (recent updates)`
        : gt`Constitution`,
      tooltip: unreadByBucket.constitution.hasUnread ? (
        <T>Constitution · Recent changes</T>
      ) : (
        <T>Constitution</T>
      ),
      hasUnread: unreadByBucket.constitution.hasUnread,
      onClick: () => openFooterBucket("constitution"),
    },
    {
      id: "principles",
      icon: FileTextIcon,
      ariaLabel: unreadByBucket.principles.hasUnread
        ? gt`Rules & principles (recent updates)`
        : gt`Rules & principles`,
      tooltip: unreadByBucket.principles.hasUnread ? (
        <T>Rules & principles · Recent changes</T>
      ) : (
        <T>Rules & principles</T>
      ),
      hasUnread: unreadByBucket.principles.hasUnread,
      onClick: () => openFooterBucket("principles"),
    },
    {
      id: "memory",
      icon: BrainIcon,
      ariaLabel: unreadByBucket.memory.hasUnread
        ? gt`Master memory (recent updates)`
        : gt`Master memory`,
      tooltip: unreadByBucket.memory.hasUnread ? (
        <T>Memory · Recent changes</T>
      ) : (
        <T context="Master assistant memory">Memory</T>
      ),
      hasUnread: unreadByBucket.memory.hasUnread,
      onClick: () => openFooterBucket("memory"),
    },
    {
      id: "dream",
      icon: MoonIcon,
      ariaLabel: unreadByBucket.dream.hasUnread
        ? gt`Dream (recent updates)`
        : latestDreamChange !== null
          ? gt`Dream changes`
          : gt`Run Dream consolidation`,
      tooltip: unreadByBucket.dream.hasUnread ? (
        <T>Dream · Recent changes</T>
      ) : latestDreamChange !== null ? (
        <T>Dream changes</T>
      ) : (
        <T>Run Dream consolidation</T>
      ),
      hasUnread: unreadByBucket.dream.hasUnread,
      onClick: () => openFooterBucket("dream"),
    },
  ];

  return (
    <>
      <div
        className="dropdown-glass isolate contain-paint overflow-hidden rounded-2xl"
        data-thread-details-card
      >
        <ThreadDetailsSection
          headingId="master-details-dream"
          title={gt`Dream`}
          separated={false}
          actions={
            <>
              <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                {dreamSessions.length}
              </span>
              <SharedTooltipTrigger
                side="left"
                label={<T>Run Dream consolidation</T>}
                render={
                  <ThreadDetailsControl
                    part="icon"
                    tone="muted"
                    aria-label={gt`Run Dream consolidation`}
                    onClick={props.onTriggerMasterDream}
                  >
                    <PlusIcon className="size-3.5" aria-hidden />
                  </ThreadDetailsControl>
                }
              />
            </>
          }
        >
          <div className="flex flex-col" data-master-dream-sessions>
            {visibleDreamSessions.length > 0 ? (
              <>
                {visibleDreamSessions.map((session) => {
                  const compactTime =
                    formatRelativeTimeLabel(session.updatedAt, messages) ||
                    formatShortTimestamp(session.updatedAt, timestampFormat);
                  const fullTime = formatDateTimeTimestamp(session.updatedAt, timestampFormat);
                  return (
                    <SharedTooltipTrigger
                      key={session.threadId}
                      side="left"
                      label={fullTime ? `${session.title} · ${fullTime}` : session.title}
                      render={
                        <ThreadDetailsControl onClick={() => openDreamThread(session.threadId)}>
                          <MoonIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                          <span
                            className={cn(
                              "min-w-0 flex-1 truncate",
                              THREAD_DETAILS_PANEL_LABEL_CLASS,
                            )}
                          >
                            {session.title}
                          </span>
                          {session.running ? (
                            <span className="size-1.5 shrink-0 rounded-full bg-primary" />
                          ) : (
                            <span className="shrink-0 font-mono text-3xs tabular-nums text-muted-foreground">
                              {compactTime}
                            </span>
                          )}
                        </ThreadDetailsControl>
                      }
                    />
                  );
                })}
                {hasOverflowDreamSessions ? (
                  <ThreadDetailsControl
                    data-master-dream-expand-toggle
                    aria-expanded={dreamSessionsExpanded}
                    onClick={() => setDreamSessionsExpanded((expanded) => !expanded)}
                  >
                    <span className="text-xs text-muted-foreground">
                      {dreamSessionsExpanded ? (
                        <T>Show less</T>
                      ) : (
                        <T>
                          +<Var>{hiddenDreamSessionCount}</Var> more
                        </T>
                      )}
                    </span>
                  </ThreadDetailsControl>
                ) : null}
              </>
            ) : (
              <ThreadDetailsControl onClick={props.onTriggerMasterDream}>
                <MoonIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate text-muted-foreground",
                    THREAD_DETAILS_PANEL_LABEL_CLASS,
                  )}
                >
                  <T>No Dream sessions yet</T>
                </span>
              </ThreadDetailsControl>
            )}
          </div>
        </ThreadDetailsSection>

        {props.isServerThread ? (
          <ThreadRelationshipsPanel
            environmentId={props.environmentId}
            threadId={props.threadId}
            showLineage
            showSideChats={false}
          />
        ) : null}

        <div className="border-t border-border/65 px-2 py-1.5" data-master-footer-actions>
          <div className="grid grid-cols-4 gap-1">
            {quickActions.map((action) => {
              const Icon = action.icon;
              return (
                <SharedTooltipTrigger
                  key={action.id}
                  side="bottom"
                  label={action.tooltip}
                  render={
                    <ThreadDetailsControl
                      tone="muted"
                      aria-label={action.ariaLabel}
                      onClick={action.onClick}
                      className="justify-center"
                    >
                      <span className="relative inline-flex">
                        <Icon className="size-3.5" aria-hidden />
                        {action.hasUnread ? (
                          <span
                            aria-hidden
                            data-master-change-badge={action.id}
                            className="pointer-events-none absolute -top-0.5 -right-1.5 size-1.5 rounded-full bg-foreground/45 ring-2 ring-popover"
                          />
                        ) : null}
                      </span>
                    </ThreadDetailsControl>
                  }
                />
              );
            })}
          </div>
        </div>
      </div>

      <div
        className="dropdown-glass isolate contain-paint overflow-hidden rounded-2xl"
        data-thread-details-card
      >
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
