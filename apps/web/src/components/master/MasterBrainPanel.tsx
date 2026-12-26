import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { masterSectionForRelativePath } from "@t3tools/shared/masterPaths";
import { useEffect, useState } from "react";

import {
  useRightPanelStore,
  type MasterBrainDiffWindow,
  type MasterBrainSection,
  type MasterInlineDiffPayload,
} from "~/rightPanelStore";
import {
  useEnvironmentMasterCatalog,
  useEnvironmentMasterChangeHistory,
  useEnvironmentMasterStateRevision,
} from "~/state/master";
import { MasterCatalogSection, type MasterCatalogKind } from "./MasterCatalogSection";
import { MasterDiffSection } from "./MasterDiffSection";
import { MasterMemoriesSection } from "./MasterMemoriesSection";
import {
  isCorePrinciplePath,
  MasterConstitutionSection,
  MasterPrinciplesSection,
  type CorePrincipleRelativePath,
} from "./MasterPrinciplesSection";
import {
  resolveBucketUnreadState,
  selectBucketLastViewedWindow,
  selectBucketSeenAtMs,
  useMasterChangeBadgeStore,
  type MasterChangeBadgeBucket,
  type MasterChangeWindow,
} from "./masterChangeBadgeStore";
import { slugifyMasterNoteFileName } from "./masterMemoryFrontmatter";
import { useMasterBrainFiles } from "./useMasterBrainFiles";

const SUBAGENT_TEMPLATE = `---\nname: \ndescription: \nisolation: shared\nreadOnly: true\n---\n\n`;
const WORKFLOW_TEMPLATE = `---\nname: \ndescription: \nsubagents: []\n---\n\n1. \n`;

function isChangeBadgeBucket(section: MasterBrainSection): section is MasterChangeBadgeBucket {
  return (
    section === "constitution" ||
    section === "principles" ||
    section === "memory" ||
    section === "dream"
  );
}

export function MasterBrainPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly masterThreadRef: ScopedThreadRef;
  readonly masterRoot: string | undefined;
  readonly initialSection?: MasterBrainSection | undefined;
  readonly initialFilePath?: string | undefined;
  readonly initialDiffWindow?: MasterBrainDiffWindow | undefined;
  readonly initialInlineDiff?: MasterInlineDiffPayload | undefined;
  readonly initialShowChanges?: boolean | undefined;
  readonly revealRequestId?: number | undefined;
  readonly onTriggerDream: () => void;
}) {
  const { entries: changeHistory, refresh: refreshChangeHistory } =
    useEnvironmentMasterChangeHistory(props.environmentId, "master-brain");
  const {
    subagents,
    workflows,
    refresh: refreshCatalog,
  } = useEnvironmentMasterCatalog(props.environmentId, "master-brain");
  const masterStateRevision = useEnvironmentMasterStateRevision(props.environmentId);
  const masterWorkspaceMutationId = `master:${masterStateRevision}`;
  const markBucketSeen = useMasterChangeBadgeStore((state) => state.markSeen);

  const [activeSection, setActiveSection] = useState<MasterBrainSection>(
    props.initialSection ?? "principles",
  );
  const [showingChanges, setShowingChanges] = useState<boolean>(
    props.initialShowChanges === true || props.initialSection === "dream",
  );
  const [handledRevealId, setHandledRevealId] = useState<number | undefined>(props.revealRequestId);

  const [activeDiffWindow, setActiveDiffWindow] = useState<MasterChangeWindow | null>(
    props.initialDiffWindow ?? null,
  );
  const [activeInlineDiff, setActiveInlineDiff] = useState<MasterInlineDiffPayload | null>(
    props.initialInlineDiff ?? null,
  );

  const initialUpperFilePath = props.initialFilePath?.toUpperCase();
  const [activePrinciplePath, setActivePrinciplePath] = useState<CorePrincipleRelativePath>(
    props.initialSection === "principles" && isCorePrinciplePath(initialUpperFilePath)
      ? initialUpperFilePath
      : "SOUL.md",
  );

  const [selectedMemoryPath, setSelectedMemoryPath] = useState<string | null>(
    props.initialSection === "memory" && props.initialFilePath !== "__new__"
      ? (props.initialFilePath ?? null)
      : null,
  );

  const [selectedSubagentPath, setSelectedSubagentPath] = useState<string | null>(
    props.initialSection === "subagents" && props.initialFilePath !== "__new__"
      ? (props.initialFilePath ?? null)
      : null,
  );
  const [selectedWorkflowPath, setSelectedWorkflowPath] = useState<string | null>(
    props.initialSection === "workflows" && props.initialFilePath !== "__new__"
      ? (props.initialFilePath ?? null)
      : null,
  );
  const [creatingCatalogKind, setCreatingCatalogKind] = useState<MasterCatalogKind | null>(
    (props.initialSection === "subagents" || props.initialSection === "workflows") &&
      props.initialFilePath === "__new__"
      ? props.initialSection
      : null,
  );
  const [catalogDraftSlug, setCatalogDraftSlug] = useState("");
  const [autoEditPath, setAutoEditPath] = useState<string | null>(null);

  const { saving, notifySaved, createFile, removeFile } = useMasterBrainFiles({
    environmentId: props.environmentId,
    masterRoot: props.masterRoot,
    onAfterMutation: () => {
      refreshCatalog();
      refreshChangeHistory();
    },
  });

  const resetCreators = () => {
    setCreatingCatalogKind(null);
    setAutoEditPath(null);
  };

  // Apply deep-link reveal requests during render (avoids setState inside useEffect)
  if (props.revealRequestId !== undefined && props.revealRequestId !== handledRevealId) {
    setHandledRevealId(props.revealRequestId);
    const nextSection =
      props.initialSection ??
      (props.initialFilePath && props.initialFilePath !== "__new__"
        ? masterSectionForRelativePath(props.initialFilePath)
        : activeSection);
    const nextShowChanges = props.initialShowChanges === true || nextSection === "dream";
    setActiveSection(nextSection);
    setShowingChanges(nextShowChanges);
    resetCreators();

    if (nextSection === "diff" || nextSection === "dream" || nextShowChanges) {
      setActiveDiffWindow(props.initialDiffWindow ?? null);
      setActiveInlineDiff(props.initialInlineDiff ?? null);
    } else if (nextSection === "principles") {
      const upper = props.initialFilePath?.toUpperCase();
      if (isCorePrinciplePath(upper)) setActivePrinciplePath(upper);
      setActiveInlineDiff(null);
    } else if (nextSection === "memory") {
      setActiveInlineDiff(null);
      setSelectedMemoryPath(
        props.initialFilePath === "__new__" ? null : (props.initialFilePath ?? null),
      );
    } else if (nextSection === "subagents" || nextSection === "workflows") {
      setActiveInlineDiff(null);
      const setSelected =
        nextSection === "subagents" ? setSelectedSubagentPath : setSelectedWorkflowPath;
      if (props.initialFilePath === "__new__") {
        setSelected(null);
        setCreatingCatalogKind(nextSection);
        setCatalogDraftSlug("");
      } else {
        setSelected(props.initialFilePath ?? null);
      }
    } else {
      setActiveInlineDiff(null);
    }
  }

  const activeBucket: MasterChangeBadgeBucket | null = isChangeBadgeBucket(activeSection)
    ? activeSection
    : null;
  const bucketSeenAtMs = useMasterChangeBadgeStore((state) =>
    activeBucket !== null ? selectBucketSeenAtMs(state, props.environmentId, activeBucket) : 0,
  );
  const bucketLastViewedWindow = useMasterChangeBadgeStore((state) =>
    activeBucket !== null
      ? selectBucketLastViewedWindow(state, props.environmentId, activeBucket)
      : null,
  );

  const bucketUnread =
    activeBucket !== null
      ? resolveBucketUnreadState(changeHistory, activeBucket, bucketSeenAtMs)
      : null;
  const bucketHasUnread = bucketUnread?.hasUnread === true;
  const bucketLatestAtMs = bucketUnread?.latestAtMs ?? 0;

  const isDiffActive = activeSection === "diff" || activeSection === "dream" || showingChanges;

  // When a persisted diff tab mounts with unseen changes and no captured window yet, mark seen so
  // the badge clears while `bucketLastViewedWindow` keeps the active diff anchored to its baseline.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes seen timestamp to persisted change-badge store when a persisted diff view opens directly
  useEffect(() => {
    if (!isDiffActive || activeInlineDiff !== null || activeDiffWindow !== null) return;
    if (activeBucket === null || !bucketHasUnread) return;
    markBucketSeen(props.environmentId, activeBucket, bucketLatestAtMs);
  }, [
    isDiffActive,
    activeInlineDiff,
    activeDiffWindow,
    activeBucket,
    bucketHasUnread,
    bucketLatestAtMs,
    props.environmentId,
    markBucketSeen,
  ]);

  const effectiveDiffWindow: MasterChangeWindow | null =
    activeDiffWindow ??
    (activeBucket !== null && bucketUnread?.hasUnread
      ? { sinceMs: bucketSeenAtMs, untilMs: bucketUnread.latestAtMs }
      : bucketLastViewedWindow);

  const jumpToFile = (relativePath: string) => {
    const targetSection = masterSectionForRelativePath(relativePath);
    setActiveSection(targetSection);
    setShowingChanges(false);
    setActiveInlineDiff(null);
    resetCreators();
    if (targetSection === "principles") {
      const upper = relativePath.toUpperCase();
      if (isCorePrinciplePath(upper)) setActivePrinciplePath(upper);
    } else if (targetSection === "memory") {
      setSelectedMemoryPath(relativePath);
    } else if (targetSection === "subagents") {
      setSelectedSubagentPath(relativePath);
    } else if (targetSection === "workflows") {
      setSelectedWorkflowPath(relativePath);
    }
    useRightPanelStore.getState().openMasterBrain(props.masterThreadRef, {
      section: targetSection,
      filePath: relativePath,
    });
  };

  const startCreatingCatalog = (kind: MasterCatalogKind) => {
    if (kind === "subagents") setSelectedSubagentPath(null);
    else setSelectedWorkflowPath(null);
    setAutoEditPath(null);
    setCreatingCatalogKind(kind);
    setCatalogDraftSlug("");
  };

  const toggleBucketDiff = (bucket: MasterChangeBadgeBucket) => {
    if (showingChanges) {
      setShowingChanges(false);
      return;
    }
    const storeState = useMasterChangeBadgeStore.getState();
    const seenAt = selectBucketSeenAtMs(storeState, props.environmentId, bucket);
    const unread = resolveBucketUnreadState(changeHistory, bucket, seenAt);
    const window = unread.hasUnread
      ? markBucketSeen(props.environmentId, bucket, unread.latestAtMs)
      : selectBucketLastViewedWindow(storeState, props.environmentId, bucket);
    setActiveDiffWindow(window);
    setActiveInlineDiff(null);
    setShowingChanges(true);
  };

  const masterRoot = props.masterRoot;
  const renderDiffElement = (bucket: MasterChangeBadgeBucket | null) => (
    <MasterDiffSection
      environmentId={props.environmentId}
      masterRoot={masterRoot}
      allChangeHistory={changeHistory}
      bucket={bucket}
      diffWindow={effectiveDiffWindow}
      activeInlineDiff={activeInlineDiff}
      onOpenFile={jumpToFile}
      onTriggerDream={bucket === "dream" ? props.onTriggerDream : undefined}
    />
  );

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
      data-master-brain-view={activeSection}
    >
      {activeSection === "diff" || activeSection === "dream" ? (
        renderDiffElement(activeSection === "dream" ? "dream" : null)
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {activeSection === "constitution" ? (
            showingChanges ? (
              renderDiffElement("constitution")
            ) : (
              <MasterConstitutionSection
                environmentId={props.environmentId}
                masterRoot={masterRoot}
                masterThreadRef={props.masterThreadRef}
                workspaceMutationId={masterWorkspaceMutationId}
                onSaved={notifySaved}
              />
            )
          ) : null}

          {activeSection === "principles" ? (
            <MasterPrinciplesSection
              environmentId={props.environmentId}
              masterRoot={masterRoot}
              masterThreadRef={props.masterThreadRef}
              workspaceMutationId={masterWorkspaceMutationId}
              activePath={activePrinciplePath}
              showingDiff={showingChanges}
              hasDiff={bucketUnread?.hasHistory === true}
              hasUnreadDiff={bucketUnread?.hasUnread === true}
              diffContent={showingChanges ? renderDiffElement("principles") : undefined}
              onSelectPath={(path) => {
                setActivePrinciplePath(path);
                setShowingChanges(false);
                setActiveInlineDiff(null);
              }}
              onToggleDiff={() => toggleBucketDiff("principles")}
              onSaved={notifySaved}
            />
          ) : null}

          {activeSection === "memory" ? (
            <MasterMemoriesSection
              environmentId={props.environmentId}
              masterRoot={masterRoot}
              masterThreadRef={props.masterThreadRef}
              workspaceMutationId={masterWorkspaceMutationId}
              selectedPath={selectedMemoryPath}
              showingDiff={showingChanges}
              hasDiff={bucketUnread?.hasHistory === true}
              hasUnreadDiff={bucketUnread?.hasUnread === true}
              diffContent={showingChanges ? renderDiffElement("memory") : undefined}
              onSelectPath={(path) => {
                setSelectedMemoryPath(path);
                setShowingChanges(false);
              }}
              onToggleDiff={() => toggleBucketDiff("memory")}
              onSaved={notifySaved}
            />
          ) : null}

          {activeSection === "subagents" || activeSection === "workflows" ? (
            <MasterCatalogSection
              {...(activeSection === "subagents"
                ? { kind: "subagents" as const, entries: subagents }
                : { kind: "workflows" as const, entries: workflows })}
              environmentId={props.environmentId}
              masterRoot={masterRoot}
              masterThreadRef={props.masterThreadRef}
              workspaceMutationId={masterWorkspaceMutationId}
              selectedPath={
                activeSection === "subagents" ? selectedSubagentPath : selectedWorkflowPath
              }
              autoEditPath={autoEditPath}
              creating={creatingCatalogKind === activeSection}
              draftSlug={catalogDraftSlug}
              saving={saving}
              onSelectPath={(path) => {
                if (activeSection === "subagents") setSelectedSubagentPath(path);
                else setSelectedWorkflowPath(path);
                setAutoEditPath(null);
              }}
              onStartCreate={() => startCreatingCatalog(activeSection)}
              onChangeDraftSlug={setCatalogDraftSlug}
              onCancelCreate={() => setCreatingCatalogKind(null)}
              onSubmitCreate={() => {
                const fileName = slugifyMasterNoteFileName(
                  catalogDraftSlug,
                  activeSection === "subagents" ? "agent" : "workflow",
                );
                const relativePath = `${activeSection}/${fileName}`;
                createFile(
                  relativePath,
                  activeSection === "subagents" ? SUBAGENT_TEMPLATE : WORKFLOW_TEMPLATE,
                  () => {
                    setCreatingCatalogKind(null);
                    setAutoEditPath(relativePath);
                    if (activeSection === "subagents") setSelectedSubagentPath(relativePath);
                    else setSelectedWorkflowPath(relativePath);
                  },
                );
              }}
              onDelete={(entry) =>
                removeFile(entry.relativePath, entry.name, () => {
                  setAutoEditPath(null);
                  if (activeSection === "subagents") setSelectedSubagentPath(null);
                  else setSelectedWorkflowPath(null);
                })
              }
              onSaved={notifySaved}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
