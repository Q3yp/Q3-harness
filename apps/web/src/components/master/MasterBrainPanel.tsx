import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { masterSectionForRelativePath } from "@t3tools/shared/masterPaths";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  BotIcon,
  BrainIcon,
  FileDiffIcon,
  FileTextIcon,
  MoonIcon,
  PlusIcon,
  ShieldIcon,
  WorkflowIcon,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  useRightPanelStore,
  type MasterBrainSection,
  type MasterInlineDiffPayload,
} from "~/rightPanelStore";
import { useThreadRelationshipShells } from "~/state/entities";
import { useEnvironmentMasterCatalog, useEnvironmentMasterChangeHistory } from "~/state/master";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { toastManager } from "../ui/toast";
import { MasterCatalogSection, type MasterCatalogKind } from "./MasterCatalogSection";
import { MasterDiffSection } from "./MasterDiffSection";
import {
  MEMORY_INDEX_PATH,
  MasterMemoriesSection,
  type LoadedMemoryEntry,
} from "./MasterMemoriesSection";
import {
  CONSTITUTION_PATH,
  CORE_PRINCIPLES,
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
import {
  formatIsoDateToday,
  parseMasterMemoryMarkdown,
  slugifyMasterNoteFileName,
} from "./masterMemoryFrontmatter";

const MEMORY_NOTE_TEMPLATE = () =>
  `---\nname: \ndescription: \ntype: feedback\nmodified: ${formatIsoDateToday()}\n---\n\n`;
const SUBAGENT_TEMPLATE = `---\nname: \ndescription: \nisolation: shared\nreadOnly: true\n---\n\n`;
const WORKFLOW_TEMPLATE = `---\nname: \ndescription: \nsubagents: []\n---\n\n1. \n`;

function parseSortableDate(modified: string | null): number {
  if (!modified) return 0;
  const parsed = Date.parse(modified);
  return Number.isNaN(parsed) ? 0 : parsed;
}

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

function sectionHeaderMeta(section: MasterBrainSection): {
  readonly icon: typeof BrainIcon;
  readonly label: ReactNode;
} {
  switch (section) {
    case "constitution":
      return { icon: ShieldIcon, label: <T>Constitution</T> };
    case "principles":
      return { icon: FileTextIcon, label: <T>Rules & principles</T> };
    case "memory":
      return { icon: BrainIcon, label: <T context="Master assistant memory">Memory</T> };
    case "dream":
      return { icon: MoonIcon, label: <T>Dream</T> };
    case "subagents":
      return { icon: BotIcon, label: <T>Custom agents</T> };
    case "workflows":
      return { icon: WorkflowIcon, label: <T>Workflows</T> };
    case "diff":
      return { icon: FileDiffIcon, label: <T>Changes</T> };
  }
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
  const messages = useMessages();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const readFileRunner = useAtomQueryRunner(projectEnvironment.readFile, {
    label: "master inspector read file",
    reportFailure: false,
    refresh: true,
  });
  const readFileStable = useStableCallback(readFileRunner);
  const writeFile = useAtomCommand(projectEnvironment.writeFile, {
    label: "master inspector write file",
  });
  const deleteFile = useAtomCommand(projectEnvironment.deleteFile, {
    label: "master inspector delete file",
  });
  const ensureMaster = useAtomCommand(projectEnvironment.openMaster, {
    label: "master inspector reassemble agents",
    reportFailure: false,
  });

  const { entries: changeHistory, refresh: refreshChangeHistory } =
    useEnvironmentMasterChangeHistory(props.environmentId);
  const {
    subagents,
    workflows,
    refresh: refreshCatalog,
  } = useEnvironmentMasterCatalog(props.environmentId);
  const relationshipShells = useThreadRelationshipShells(props.masterThreadRef);
  const markBucketSeen = useMasterChangeBadgeStore((state) => state.markSeen);

  const [activeSection, setActiveSection] = useState<MasterBrainSection>(
    props.initialSection ?? "principles",
  );
  const [showingChanges, setShowingChanges] = useState<boolean>(props.initialShowChanges === true);
  const [handledRevealId, setHandledRevealId] = useState<number | undefined>(undefined);
  const [refreshTick, setRefreshTick] = useState(0);

  const [selectedChangeId, setSelectedChangeId] = useState<string | null>(
    props.initialChangeId ?? null,
  );
  const [selectedDiffFilePath, setSelectedDiffFilePath] = useState<string | null>(
    props.initialFilePath ?? props.initialInlineDiff?.filePath ?? null,
  );
  const [activeInlineDiff, setActiveInlineDiff] = useState<MasterInlineDiffPayload | null>(
    props.initialInlineDiff ?? null,
  );

  const [principleContents, setPrincipleContents] = useState<Readonly<Record<string, string>>>({});
  const [constitutionContents, setConstitutionContents] = useState<string>("");
  const [activePrinciplePath, setActivePrinciplePath] =
    useState<CorePrincipleRelativePath>("AGENT.md");
  const [editingPrinciple, setEditingPrinciple] = useState(false);
  const [principleDraft, setPrincipleDraft] = useState("");

  const [loadedMemoryState, setLoadedMemoryState] = useState<{
    readonly key: string;
    readonly entries: ReadonlyArray<LoadedMemoryEntry>;
  }>({ key: "", entries: [] });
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
  const [saving, setSaving] = useState(false);

  const masterRoot = props.masterRoot;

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

  const memoryDirQuery = useEnvironmentQuery(
    masterRoot
      ? projectEnvironment.listEntries({
          environmentId: props.environmentId,
          input: { cwd: masterRoot, directoryPath: "memory" },
        })
      : null,
    messages,
  );
  const memoryIndexQuery = useEnvironmentQuery(
    masterRoot
      ? projectEnvironment.readFile({
          environmentId: props.environmentId,
          input: { cwd: masterRoot, relativePath: MEMORY_INDEX_PATH, allowMissing: true },
        })
      : null,
    messages,
  );

  const memoryFilesKey = (memoryDirQuery.data?.entries ?? [])
    .filter((entry) => entry.kind === "file" && entry.path.toLowerCase().endsWith(".md"))
    .map((entry) => entry.path)
    .join("\0");
  const memoryFetchKey = `${masterRoot ?? ""}\0${props.environmentId}\0${memoryFilesKey}\0${refreshTick}`;
  const principleFetchKey = `${masterRoot ?? ""}\0${props.environmentId}\0${refreshTick}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Master memory markdown files from the server filesystem when listing or refresh tick changes
  useEffect(() => {
    if (!masterRoot || memoryFilesKey.length === 0) return;
    let cancelled = false;
    void Promise.all(
      memoryFilesKey.split("\0").map((relativePath) =>
        readFileStable({
          environmentId: props.environmentId,
          input: { cwd: masterRoot, relativePath, allowMissing: true },
        }).then((result): LoadedMemoryEntry | null => {
          if (result._tag !== "Success" || result.value.exists === false) return null;
          return {
            relativePath,
            rawContents: result.value.contents,
            parsed: parseMasterMemoryMarkdown(result.value.contents, relativePath),
          };
        }),
      ),
    ).then((loaded) => {
      if (cancelled) return;
      const valid = loaded
        .filter((entry): entry is LoadedMemoryEntry => entry !== null)
        .toSorted((left, right) => {
          const diff =
            parseSortableDate(right.parsed.modified) - parseSortableDate(left.parsed.modified);
          return diff !== 0 ? diff : left.parsed.name.localeCompare(right.parsed.name);
        });
      setLoadedMemoryState({ key: memoryFetchKey, entries: valid });
    });
    return () => {
      cancelled = true;
    };
  }, [masterRoot, props.environmentId, memoryFilesKey, memoryFetchKey, readFileStable]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Master core principle files and read-only constitution from the server filesystem
  useEffect(() => {
    if (!masterRoot || principleFetchKey.length === 0) return;
    let cancelled = false;
    const paths = [...CORE_PRINCIPLES.map((spec) => spec.relativePath), CONSTITUTION_PATH];
    void Promise.all(
      paths.map((relativePath) =>
        readFileStable({
          environmentId: props.environmentId,
          input: { cwd: masterRoot, relativePath, allowMissing: true },
        }).then((result) => ({
          relativePath,
          contents:
            result._tag === "Success" && result.value.exists !== false ? result.value.contents : "",
        })),
      ),
    ).then((loaded) => {
      if (cancelled) return;
      const next: Record<string, string> = {};
      for (const item of loaded) {
        if (item.relativePath === CONSTITUTION_PATH) {
          setConstitutionContents(item.contents);
        } else {
          next[item.relativePath] = item.contents;
        }
      }
      setPrincipleContents(next);
    });
    return () => {
      cancelled = true;
    };
  }, [masterRoot, props.environmentId, principleFetchKey, readFileStable]);

  const memoryEntries = masterRoot && memoryFilesKey.length > 0 ? loadedMemoryState.entries : [];
  const memoryIndexContents =
    memoryIndexQuery.data?.exists !== false ? (memoryIndexQuery.data?.contents ?? "") : "";

  const scopedChangeHistory = isChangeBadgeBucket(activeSection)
    ? filterChangeHistoryForBucket(changeHistory, activeSection)
    : changeHistory;

  const dreamSessions = (() => {
    const list: Array<{
      readonly threadId: ThreadId;
      readonly title: string;
      readonly updatedAt: string;
      readonly running: boolean;
    }> = relationshipShells
      .filter(
        (shell) =>
          shell.lineage.parentThreadId === props.masterThreadRef.threadId &&
          shell.lineage.sideChatKind === "dream",
      )
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )
      .map((shell) => ({
        threadId: shell.id,
        title: shell.title,
        updatedAt: DateTime.formatIso(shell.updatedAt),
        running:
          shell.status === "running" || shell.status === "starting" || shell.status === "preparing",
      }));
    const seen = new Set<ThreadId>(list.map((entry) => entry.threadId));
    for (const entry of changeHistory) {
      if (entry.kind !== "dream" || !entry.threadId || seen.has(entry.threadId)) continue;
      seen.add(entry.threadId);
      list.push({
        threadId: entry.threadId,
        title: entry.summary ?? gt`Dream consolidation`,
        updatedAt: entry.createdAt,
        running: false,
      });
    }
    return list;
  })();

  const openDreamSession = (dreamThreadId: ThreadId) => {
    useRightPanelStore.getState().openThread(props.masterThreadRef, dreamThreadId);
  };

  const refreshAll = () => {
    memoryDirQuery.refresh();
    memoryIndexQuery.refresh();
    refreshCatalog();
    refreshChangeHistory();
    setRefreshTick((tick) => tick + 1);
  };

  const saveFile = (
    relativePath: string,
    contents: string,
    options: { readonly reassembleAgents: boolean; readonly onDone: () => void },
  ) => {
    if (!masterRoot) return;
    setSaving(true);
    void writeFile({
      environmentId: props.environmentId,
      input: { cwd: masterRoot, relativePath, contents },
    })
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          toastManager.add({
            type: "error",
            title: gt`Could not save changes`,
            description: thrownErrorMessage(squashAtomCommandFailure(result)),
          });
          return;
        }
        if (options.reassembleAgents) {
          void ensureMaster({ environmentId: props.environmentId, input: {} });
          toastManager.add({ type: "success", title: gt`Saved and applied immediately` });
        } else {
          toastManager.add({ type: "success", title: gt`Saved` });
        }
        refreshAll();
        options.onDone();
      })
      .finally(() => {
        setSaving(false);
      });
  };

  const removeFile = (
    relativePath: string,
    displayName: string,
    options: { readonly reassembleAgents: boolean; readonly onDone: () => void },
  ) => {
    if (!masterRoot) return;
    void (
      requestConfirmDialog(gt`Delete "${displayName}"? This removes ${relativePath} from Master.`, {
        variant: "destructive",
      }) ?? Promise.resolve(true)
    ).then((confirmed) => {
      if (!confirmed) return;
      setSaving(true);
      void deleteFile({
        environmentId: props.environmentId,
        input: { cwd: masterRoot, relativePath },
      })
        .then((result) => {
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            toastManager.add({
              type: "error",
              title: gt`Could not delete file`,
              description: thrownErrorMessage(squashAtomCommandFailure(result)),
            });
            return;
          }
          if (options.reassembleAgents) {
            void ensureMaster({ environmentId: props.environmentId, input: {} });
          }
          toastManager.add({ type: "success", title: gt`Deleted` });
          refreshAll();
          options.onDone();
        })
        .finally(() => {
          setSaving(false);
        });
    });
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
    if (!masterRoot) return;
    void readFileStable({
      environmentId: props.environmentId,
      input: { cwd: masterRoot, relativePath, allowMissing: true },
    }).then((result) => {
      setCatalogDraftContents(
        result._tag === "Success" && result.value.exists !== false ? result.value.contents : "",
      );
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
  const headerMeta = sectionHeaderMeta(activeSection);
  const HeaderIcon = headerMeta.icon;

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
      data-master-brain-view={activeSection}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/65 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {showingChanges && activeSection !== "diff" ? (
            <Button
              variant="ghost-muted"
              size="xs"
              onClick={() => setShowingChanges(false)}
              aria-label={gt`Back`}
            >
              <ArrowLeftIcon aria-hidden />
              <span>{headerMeta.label}</span>
            </Button>
          ) : (
            <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
              <HeaderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate">{headerMeta.label}</span>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!renderDiffView &&
          isChangeBadgeBucket(activeSection) &&
          scopedChangeHistory.length > 0 ? (
            <Button variant="ghost-muted" size="xs" onClick={openScopedChanges}>
              <FileDiffIcon aria-hidden />
              <span>
                <T>Changes</T>
              </span>
            </Button>
          ) : null}

          {!renderDiffView && activeSection === "dream" ? (
            <Button
              variant="ghost-muted"
              size="xs"
              onClick={props.onTriggerDream}
              aria-label={gt`Run Dream consolidation`}
            >
              <MoonIcon aria-hidden />
              <span>
                <T>Run Dream</T>
              </span>
            </Button>
          ) : null}

          {!renderDiffView && activeSection === "memory" ? (
            <Button
              variant="ghost-muted"
              size="icon-xs"
              onClick={() => {
                setSelectedMemoryPath(null);
                setEditingMemory(false);
                setCreatingMemory(true);
                setMemoryDraftSlug("");
                setMemoryDraftContents(MEMORY_NOTE_TEMPLATE());
              }}
              aria-label={gt`New memory note`}
            >
              <PlusIcon aria-hidden />
            </Button>
          ) : null}

          {!renderDiffView && (activeSection === "subagents" || activeSection === "workflows") ? (
            <Button
              variant="ghost-muted"
              size="icon-xs"
              onClick={() => startCreatingCatalog(activeSection)}
              aria-label={activeSection === "subagents" ? gt`New custom agent` : gt`New workflow`}
            >
              <PlusIcon aria-hidden />
            </Button>
          ) : null}
        </div>
      </div>

      {renderDiffView ? (
        <MasterDiffSection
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
              <div className="space-y-4">
                {dreamSessions.length > 0 ? (
                  <div className="divide-y divide-border/60 rounded-xl border border-border/65">
                    {dreamSessions.map((session) => (
                      <button
                        key={session.threadId}
                        type="button"
                        onClick={() => openDreamSession(session.threadId)}
                        className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-muted/45"
                      >
                        <MoonIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                          {session.title}
                        </span>
                        {session.running ? (
                          <span className="size-1.5 shrink-0 rounded-full bg-primary" />
                        ) : (
                          <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                            {formatDayAwareTimestamp(
                              session.updatedAt,
                              timestampFormat,
                              undefined,
                              undefined,
                              messages,
                            )}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="py-10 text-center text-sm text-muted-foreground">
                    <T>No Dream sessions recorded yet.</T>
                  </div>
                )}
              </div>
            ) : null}

            {activeSection === "subagents" || activeSection === "workflows" ? (
              <MasterCatalogSection
                kind={activeSection}
                masterRoot={masterRoot}
                masterThreadRef={props.masterThreadRef}
                entries={activeSection === "subagents" ? subagents : workflows}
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
