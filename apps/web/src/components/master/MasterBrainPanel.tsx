import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { masterSectionForRelativePath } from "@t3tools/shared/masterPaths";
import { useState } from "react";

import {
  useRightPanelStore,
  type MasterBrainSection,
  type MasterInlineDiffPayload,
} from "~/rightPanelStore";
import { useEnvironmentMasterCatalog, useEnvironmentMasterChangeHistory } from "~/state/master";
import { MasterBrainToolbar } from "./MasterBrainToolbar";
import { MasterCatalogSection, type MasterCatalogKind } from "./MasterCatalogSection";
import { MasterDiffSection } from "./MasterDiffSection";
import { MasterMemoriesSection } from "./MasterMemoriesSection";
import {
  MasterConstitutionSection,
  MasterPrinciplesSection,
  type CorePrincipleRelativePath,
} from "./MasterPrinciplesSection";
import {
  filterChangeHistoryForBucket,
  parseChangeTimestampMs,
  useMasterChangeBadgeStore,
  type MasterChangeBadgeBucket,
} from "./masterChangeBadgeStore";
import { formatIsoDateToday, slugifyMasterNoteFileName } from "./masterMemoryFrontmatter";
import { useMasterBrainFiles } from "./useMasterBrainFiles";

const MEMORY_NOTE_TEMPLATE = () =>
  `---\nname: \ndescription: \ntype: feedback\nmodified: ${formatIsoDateToday()}\n---\n\n`;
const SUBAGENT_TEMPLATE = `---\nname: \ndescription: \nisolation: shared\nreadOnly: true\n---\n\n`;
const WORKFLOW_TEMPLATE = `---\nname: \ndescription: \nsubagents: []\n---\n\n1. \n`;

function isCorePrinciplePath(value: string | undefined): value is CorePrincipleRelativePath {
  return value === "AGENT.md" || value === "USER.md" || value === "SOUL.md";
}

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
  readonly initialChangeId?: string | undefined;
  readonly initialInlineDiff?: MasterInlineDiffPayload | undefined;
  readonly initialShowChanges?: boolean | undefined;
  readonly revealRequestId?: number | undefined;
  readonly onTriggerDream: () => void;
}) {
  const { entries: changeHistory, refresh: refreshChangeHistory } =
    useEnvironmentMasterChangeHistory(props.environmentId);
  const {
    subagents,
    workflows,
    refresh: refreshCatalog,
  } = useEnvironmentMasterCatalog(props.environmentId);
  const markBucketSeen = useMasterChangeBadgeStore((state) => state.markSeen);

  const [activeSection, setActiveSection] = useState<MasterBrainSection>(
    props.initialSection ?? "principles",
  );
  const [showingChanges, setShowingChanges] = useState<boolean>(props.initialShowChanges === true);
  const [handledRevealId, setHandledRevealId] = useState<number | undefined>(undefined);

  const [selectedChangeId, setSelectedChangeId] = useState<string | null>(
    props.initialChangeId ?? null,
  );
  const [selectedDiffFilePath, setSelectedDiffFilePath] = useState<string | null>(
    props.initialFilePath ?? props.initialInlineDiff?.filePath ?? null,
  );
  const [activeInlineDiff, setActiveInlineDiff] = useState<MasterInlineDiffPayload | null>(
    props.initialInlineDiff ?? null,
  );

  const [activePrinciplePath, setActivePrinciplePath] =
    useState<CorePrincipleRelativePath>("AGENT.md");

  const [selectedMemoryPath, setSelectedMemoryPath] = useState<string | null>(null);
  const [creatingMemory, setCreatingMemory] = useState(false);
  const [memoryDraftSlug, setMemoryDraftSlug] = useState("");

  const [selectedSubagentPath, setSelectedSubagentPath] = useState<string | null>(null);
  const [selectedWorkflowPath, setSelectedWorkflowPath] = useState<string | null>(null);
  const [creatingCatalogKind, setCreatingCatalogKind] = useState<MasterCatalogKind | null>(null);
  const [catalogDraftSlug, setCatalogDraftSlug] = useState("");
  const [autoEditPath, setAutoEditPath] = useState<string | null>(null);

  const { saving, memoryEntries, notifySaved, createFile, removeFile } = useMasterBrainFiles({
    environmentId: props.environmentId,
    masterRoot: props.masterRoot,
    onAfterMutation: () => {
      refreshCatalog();
      refreshChangeHistory();
    },
  });

  const resetCreators = () => {
    setCreatingMemory(false);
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
      setSelectedChangeId(props.initialChangeId ?? null);
      setSelectedDiffFilePath(props.initialFilePath ?? props.initialInlineDiff?.filePath ?? null);
      setActiveInlineDiff(props.initialInlineDiff ?? null);
    } else if (nextSection === "principles") {
      const upper = props.initialFilePath?.toUpperCase();
      if (isCorePrinciplePath(upper)) setActivePrinciplePath(upper);
    } else if (nextSection === "memory") {
      if (props.initialFilePath === "__new__") {
        setSelectedMemoryPath(null);
        setCreatingMemory(true);
        setMemoryDraftSlug("");
      } else {
        setSelectedMemoryPath(props.initialFilePath ?? null);
      }
    } else if (nextSection === "subagents" || nextSection === "workflows") {
      const setSelected =
        nextSection === "subagents" ? setSelectedSubagentPath : setSelectedWorkflowPath;
      if (props.initialFilePath === "__new__") {
        setSelected(null);
        setCreatingCatalogKind(nextSection);
        setCatalogDraftSlug("");
      } else {
        setSelected(props.initialFilePath ?? null);
      }
    }
  }

  const scopedChangeHistory = isChangeBadgeBucket(activeSection)
    ? filterChangeHistoryForBucket(changeHistory, activeSection)
    : changeHistory;

  const jumpToFile = (relativePath: string) => {
    const targetSection = masterSectionForRelativePath(relativePath);
    setActiveSection(targetSection);
    setShowingChanges(false);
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

  const openScopedChanges = () => {
    if (isChangeBadgeBucket(activeSection) && scopedChangeHistory[0]) {
      const latestAtMs = Math.max(
        ...scopedChangeHistory.map((entry) => parseChangeTimestampMs(entry.createdAt)),
      );
      markBucketSeen(props.environmentId, activeSection, latestAtMs);
      setSelectedChangeId(scopedChangeHistory[0].id);
      setSelectedDiffFilePath(scopedChangeHistory[0].files[0]?.path ?? null);
      setActiveInlineDiff(null);
    }
    setShowingChanges(true);
  };

  const renderDiffView = activeSection === "diff" || activeSection === "dream" || showingChanges;
  const masterRoot = props.masterRoot;

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
      data-master-brain-view={activeSection}
    >
      <MasterBrainToolbar
        activeSection={activeSection}
        showBackButton={showingChanges && activeSection !== "diff" && activeSection !== "dream"}
        showChangesAction={
          !renderDiffView && isChangeBadgeBucket(activeSection) && scopedChangeHistory.length > 0
        }
        showRunDreamAction={activeSection === "dream"}
        showNewMemoryAction={!renderDiffView && activeSection === "memory"}
        showNewCatalogAction={
          !renderDiffView && (activeSection === "subagents" || activeSection === "workflows")
        }
        onBack={() => setShowingChanges(false)}
        onOpenChanges={openScopedChanges}
        onTriggerDream={props.onTriggerDream}
        onNewMemory={() => {
          setSelectedMemoryPath(null);
          setAutoEditPath(null);
          setCreatingMemory(true);
          setMemoryDraftSlug("");
        }}
        onNewCatalog={startCreatingCatalog}
      />

      {renderDiffView ? (
        <MasterDiffSection
          environmentId={props.environmentId}
          changeHistory={scopedChangeHistory}
          selectedChangeId={selectedChangeId}
          selectedDiffFilePath={selectedDiffFilePath}
          activeInlineDiff={activeInlineDiff}
          onSelectChange={(changeId, firstFilePath) => {
            setSelectedChangeId(changeId);
            setSelectedDiffFilePath(firstFilePath);
            setActiveInlineDiff(null);
          }}
          onSelectFile={setSelectedDiffFilePath}
          onOpenFile={jumpToFile}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {activeSection === "constitution" ? (
            <MasterConstitutionSection
              environmentId={props.environmentId}
              masterRoot={masterRoot}
              masterThreadRef={props.masterThreadRef}
            />
          ) : null}

          {activeSection === "principles" ? (
            <MasterPrinciplesSection
              environmentId={props.environmentId}
              masterRoot={masterRoot}
              masterThreadRef={props.masterThreadRef}
              activePath={activePrinciplePath}
              onSelectPath={setActivePrinciplePath}
              onSaved={notifySaved}
            />
          ) : null}

          {activeSection === "memory" ? (
            <MasterMemoriesSection
              environmentId={props.environmentId}
              masterRoot={masterRoot}
              masterThreadRef={props.masterThreadRef}
              memoryEntries={memoryEntries}
              selectedPath={selectedMemoryPath}
              autoEditPath={autoEditPath}
              creating={creatingMemory}
              draftSlug={memoryDraftSlug}
              saving={saving}
              onSelectPath={(path) => {
                setSelectedMemoryPath(path);
                setAutoEditPath(null);
              }}
              onChangeDraftSlug={setMemoryDraftSlug}
              onCancelCreate={() => setCreatingMemory(false)}
              onSubmitCreate={() => {
                const fileName = slugifyMasterNoteFileName(memoryDraftSlug, "note");
                const relativePath = `memory/${fileName}`;
                createFile(relativePath, MEMORY_NOTE_TEMPLATE(), () => {
                  setCreatingMemory(false);
                  setAutoEditPath(relativePath);
                  setSelectedMemoryPath(relativePath);
                });
              }}
              onDelete={(entry) =>
                removeFile(entry.relativePath, entry.parsed.name, () => {
                  setSelectedMemoryPath(null);
                  setAutoEditPath(null);
                })
              }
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
