import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { masterSectionForRelativePath } from "@t3tools/shared/masterPaths";
import { useGT } from "gt-react";
import { useState } from "react";

import {
  useRightPanelStore,
  type MasterBrainSection,
  type MasterInlineDiffPayload,
} from "~/rightPanelStore";
import { useMasterProjectDreamShells, useProjects } from "~/state/entities";
import { useEnvironmentMasterCatalog, useEnvironmentMasterChangeHistory } from "~/state/master";
import { ScrollArea } from "../ui/scroll-area";
import { MasterBrainToolbar } from "./MasterBrainToolbar";
import { MasterCatalogSection, type MasterCatalogKind } from "./MasterCatalogSection";
import { MasterDiffSection } from "./MasterDiffSection";
import { MasterDreamSection } from "./MasterDreamSection";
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
import { deriveMasterDreamSessions } from "./masterDreamSessions";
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
  const gt = useGT();
  const { entries: changeHistory, refresh: refreshChangeHistory } =
    useEnvironmentMasterChangeHistory(props.environmentId);
  const {
    subagents,
    workflows,
    refresh: refreshCatalog,
  } = useEnvironmentMasterCatalog(props.environmentId);
  const projects = useProjects();
  const masterProjectId =
    projects.find(
      (project) => project.environmentId === props.environmentId && project.isMaster === true,
    )?.id ?? null;
  const dreamShells = useMasterProjectDreamShells(props.environmentId, masterProjectId);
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
  const [editingPrinciple, setEditingPrinciple] = useState(false);
  const [principleDraft, setPrincipleDraft] = useState("");

  const [selectedMemoryPath, setSelectedMemoryPath] = useState<string | null>(null);
  const [editingMemory, setEditingMemory] = useState(false);
  const [creatingMemory, setCreatingMemory] = useState(false);
  const [memoryDraftSlug, setMemoryDraftSlug] = useState("");
  const [memoryDraftContents, setMemoryDraftContents] = useState("");

  const [selectedSubagentPath, setSelectedSubagentPath] = useState<string | null>(null);
  const [selectedWorkflowPath, setSelectedWorkflowPath] = useState<string | null>(null);
  const [editingCatalogFile, setEditingCatalogFile] = useState(false);
  const [creatingCatalogKind, setCreatingCatalogKind] = useState<MasterCatalogKind | null>(null);
  const [catalogDraftSlug, setCatalogDraftSlug] = useState("");
  const [catalogDraftContents, setCatalogDraftContents] = useState("");

  const {
    saving,
    principleContents,
    constitutionContents,
    memoryEntries,
    memoryIndexContents,
    readFileText,
    saveFile,
    removeFile,
  } = useMasterBrainFiles({
    environmentId: props.environmentId,
    masterRoot: props.masterRoot,
    onAfterMutation: () => {
      refreshCatalog();
      refreshChangeHistory();
    },
  });

  const resetEditors = () => {
    setEditingPrinciple(false);
    setEditingMemory(false);
    setCreatingMemory(false);
    setEditingCatalogFile(false);
    setCreatingCatalogKind(null);
  };

  // Apply deep-link reveal requests during render (avoids setState inside useEffect)
  if (props.revealRequestId !== undefined && props.revealRequestId !== handledRevealId) {
    setHandledRevealId(props.revealRequestId);
    const nextSection =
      props.initialSection ??
      (props.initialFilePath && props.initialFilePath !== "__new__"
        ? masterSectionForRelativePath(props.initialFilePath)
        : activeSection);
    const nextShowChanges = props.initialShowChanges === true;
    setActiveSection(nextSection);
    setShowingChanges(nextShowChanges);
    resetEditors();

    if (nextSection === "diff" || nextShowChanges) {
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
        setMemoryDraftContents(MEMORY_NOTE_TEMPLATE());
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
        setCatalogDraftContents(
          nextSection === "subagents" ? SUBAGENT_TEMPLATE : WORKFLOW_TEMPLATE,
        );
      } else {
        setSelected(props.initialFilePath ?? null);
      }
    }
  }

  const scopedChangeHistory = isChangeBadgeBucket(activeSection)
    ? filterChangeHistoryForBucket(changeHistory, activeSection)
    : changeHistory;

  const dreamSessions = deriveMasterDreamSessions({
    dreamShells,
    changeHistory,
    fallbackTitle: gt`Dream consolidation`,
  });

  const openDreamSession = (dreamThreadId: ThreadId) => {
    useRightPanelStore.getState().openThread(props.masterThreadRef, dreamThreadId);
  };

  const jumpToFile = (relativePath: string) => {
    const targetSection = masterSectionForRelativePath(relativePath);
    setActiveSection(targetSection);
    setShowingChanges(false);
    resetEditors();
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

  const openCatalogEditor = (relativePath: string) => {
    void readFileText(relativePath).then((contents) => {
      if (contents === null) return;
      setCatalogDraftContents(contents);
      setEditingCatalogFile(true);
    });
  };

  const startCreatingCatalog = (kind: MasterCatalogKind) => {
    if (kind === "subagents") setSelectedSubagentPath(null);
    else setSelectedWorkflowPath(null);
    setEditingCatalogFile(false);
    setCreatingCatalogKind(kind);
    setCatalogDraftSlug("");
    setCatalogDraftContents(kind === "subagents" ? SUBAGENT_TEMPLATE : WORKFLOW_TEMPLATE);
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

  const renderDiffView = activeSection === "diff" || showingChanges;
  const masterRoot = props.masterRoot;

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
      data-master-brain-view={activeSection}
    >
      <MasterBrainToolbar
        activeSection={activeSection}
        showBackButton={showingChanges && activeSection !== "diff"}
        showChangesAction={
          !renderDiffView && isChangeBadgeBucket(activeSection) && scopedChangeHistory.length > 0
        }
        showRunDreamAction={!renderDiffView && activeSection === "dream"}
        showNewMemoryAction={!renderDiffView && activeSection === "memory"}
        showNewCatalogAction={
          !renderDiffView && (activeSection === "subagents" || activeSection === "workflows")
        }
        onBack={() => setShowingChanges(false)}
        onOpenChanges={openScopedChanges}
        onTriggerDream={props.onTriggerDream}
        onNewMemory={() => {
          setSelectedMemoryPath(null);
          setEditingMemory(false);
          setCreatingMemory(true);
          setMemoryDraftSlug("");
          setMemoryDraftContents(MEMORY_NOTE_TEMPLATE());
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
        <ScrollArea className="min-h-0 flex-1">
          <div className="p-4">
            {activeSection === "constitution" ? (
              <MasterConstitutionSection
                masterRoot={masterRoot}
                masterThreadRef={props.masterThreadRef}
                contents={constitutionContents}
              />
            ) : null}

            {activeSection === "principles" ? (
              <MasterPrinciplesSection
                masterRoot={masterRoot}
                masterThreadRef={props.masterThreadRef}
                contentsByPath={principleContents}
                activePath={activePrinciplePath}
                editing={editingPrinciple}
                draft={principleDraft}
                saving={saving}
                onSelectPath={(path) => {
                  setActivePrinciplePath(path);
                  setEditingPrinciple(false);
                }}
                onStartEdit={() => {
                  setPrincipleDraft(principleContents[activePrinciplePath] ?? "");
                  setEditingPrinciple(true);
                }}
                onChangeDraft={setPrincipleDraft}
                onCancelEdit={() => setEditingPrinciple(false)}
                onSaveEdit={() =>
                  saveFile(activePrinciplePath, principleDraft, {
                    reassembleAgents: true,
                    onDone: () => setEditingPrinciple(false),
                  })
                }
              />
            ) : null}

            {activeSection === "memory" ? (
              <MasterMemoriesSection
                masterRoot={masterRoot}
                masterThreadRef={props.masterThreadRef}
                memoryIndexContents={memoryIndexContents}
                memoryEntries={memoryEntries}
                selectedPath={selectedMemoryPath}
                editing={editingMemory}
                creating={creatingMemory}
                draftSlug={memoryDraftSlug}
                draftContents={memoryDraftContents}
                saving={saving}
                onSelectPath={(path) => {
                  setSelectedMemoryPath(path);
                  setEditingMemory(false);
                }}
                onChangeDraftSlug={setMemoryDraftSlug}
                onChangeDraftContents={setMemoryDraftContents}
                onStartEdit={(contents) => {
                  setMemoryDraftContents(contents);
                  setEditingMemory(true);
                }}
                onCancelEdit={() => setEditingMemory(false)}
                onSaveEdit={(relativePath, reassembleAgents) =>
                  saveFile(relativePath, memoryDraftContents, {
                    reassembleAgents,
                    onDone: () => setEditingMemory(false),
                  })
                }
                onCancelCreate={() => setCreatingMemory(false)}
                onSubmitCreate={() => {
                  const fileName = slugifyMasterNoteFileName(memoryDraftSlug, "note");
                  const relativePath = `memory/${fileName}`;
                  saveFile(relativePath, memoryDraftContents, {
                    reassembleAgents: false,
                    onDone: () => {
                      setCreatingMemory(false);
                      setSelectedMemoryPath(relativePath);
                    },
                  });
                }}
                onDelete={(entry) =>
                  removeFile(entry.relativePath, entry.parsed.name, {
                    reassembleAgents: false,
                    onDone: () => setSelectedMemoryPath(null),
                  })
                }
              />
            ) : null}

            {activeSection === "dream" ? (
              <MasterDreamSection sessions={dreamSessions} onOpenSession={openDreamSession} />
            ) : null}

            {activeSection === "subagents" || activeSection === "workflows" ? (
              <MasterCatalogSection
                {...(activeSection === "subagents"
                  ? { kind: "subagents" as const, entries: subagents }
                  : { kind: "workflows" as const, entries: workflows })}
                masterRoot={masterRoot}
                masterThreadRef={props.masterThreadRef}
                selectedPath={
                  activeSection === "subagents" ? selectedSubagentPath : selectedWorkflowPath
                }
                creating={creatingCatalogKind === activeSection}
                editing={editingCatalogFile}
                draftSlug={catalogDraftSlug}
                draftContents={catalogDraftContents}
                saving={saving}
                onSelectPath={(path) => {
                  if (activeSection === "subagents") setSelectedSubagentPath(path);
                  else setSelectedWorkflowPath(path);
                  setEditingCatalogFile(false);
                }}
                onChangeDraftSlug={setCatalogDraftSlug}
                onChangeDraftContents={setCatalogDraftContents}
                onStartEdit={openCatalogEditor}
                onCancelEdit={() => setEditingCatalogFile(false)}
                onSaveEdit={(relativePath) =>
                  saveFile(relativePath, catalogDraftContents, {
                    reassembleAgents: false,
                    onDone: () => setEditingCatalogFile(false),
                  })
                }
                onCancelCreate={() => setCreatingCatalogKind(null)}
                onSubmitCreate={() => {
                  const fileName = slugifyMasterNoteFileName(
                    catalogDraftSlug,
                    activeSection === "subagents" ? "agent" : "workflow",
                  );
                  const relativePath = `${activeSection}/${fileName}`;
                  saveFile(relativePath, catalogDraftContents, {
                    reassembleAgents: false,
                    onDone: () => {
                      setCreatingCatalogKind(null);
                      if (activeSection === "subagents") setSelectedSubagentPath(relativePath);
                      else setSelectedWorkflowPath(relativePath);
                    },
                  });
                }}
                onDelete={(entry) =>
                  removeFile(entry.relativePath, entry.name, {
                    reassembleAgents: false,
                    onDone: () => {
                      if (activeSection === "subagents") setSelectedSubagentPath(null);
                      else setSelectedWorkflowPath(null);
                    },
                  })
                }
              />
            ) : null}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}
