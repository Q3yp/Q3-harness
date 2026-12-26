import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemWriteScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MasterChangeHistoryEntry } from "@t3tools/contracts/master";
import { DEFAULT_DREAM_PROMPT } from "@t3tools/shared/composerTrigger";
import { isMasterConstitutionRelativePath } from "@t3tools/shared/masterPaths";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useProjects, useThreadShells } from "../../state/entities";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { filesystemEnvironment } from "../../state/filesystem";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import { useStartSideChat } from "../threads/useStartSideChat";
import { markMasterBrainChangesSeen } from "./masterChangeBadge";
import { MasterBrainFileSheet, type MasterBrainFileTarget } from "./MasterBrainFileSheet";
import {
  MASTER_BRAIN_GRADIENT_FILES,
  MASTER_CONSTITUTION_PATH,
  MASTER_SUBAGENT_TEMPLATE,
  MASTER_WORKFLOW_TEMPLATE,
  selectActiveMasterThreads,
  slugifyMasterCatalogFileName,
} from "./masterHelpers";

export type MasterBrainTab = "brain" | "constitution" | "catalog" | "changes";

export type MasterBrainRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly initialTab?: MasterBrainTab;
  readonly initialFilePath?: string;
}>;

function resolveInitialFileTarget(filePath: string | undefined): MasterBrainFileTarget | null {
  if (!filePath || isMasterConstitutionRelativePath(filePath)) return null;
  const known = MASTER_BRAIN_GRADIENT_FILES.find(
    (item) => item.path.toLowerCase() === filePath.toLowerCase(),
  );
  if (known) {
    return {
      relativePath: known.path,
      title: known.fileName,
      canDelete: false,
    };
  }
  const title = filePath.split("/").pop() ?? filePath;
  const canDelete =
    filePath.startsWith("memory/") ||
    filePath.startsWith("workflows/") ||
    filePath.startsWith("subagents/");
  return {
    relativePath: filePath,
    title,
    canDelete,
  };
}

export function MasterBrainRouteScreen(props: MasterBrainRouteProps) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const markdownStyles = useMarkdownPreviewStyles();
  const environmentId = EnvironmentId.make(props.route.params.environmentId);

  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const projects = useProjects();
  const threads = useThreadShells();
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const openMaster = useAtomCommand(projectEnvironment.openMaster, { reportFailure: false });
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const startSideChat = useStartSideChat();
  const openLinkedThread = useOpenLinkedThread();

  const masterProject =
    projects.find(
      (project) => project.environmentId === environmentId && project.isMaster === true,
    ) ?? null;
  const masterWorkspaceRoot =
    serverConfig?.masterWorkspaceRoot ?? masterProject?.workspaceRoot ?? null;

  const [tab, setTab] = useState<MasterBrainTab>(props.route.params.initialTab ?? "brain");
  const [selectedFile, setSelectedFile] = useState<MasterBrainFileTarget | null>(() =>
    resolveInitialFileTarget(props.route.params.initialFilePath),
  );
  const [createKind, setCreateKind] = useState<"workflow" | "subagent" | null>(null);
  const [createName, setCreateName] = useState("");
  const [creating, setCreating] = useState(false);
  const [initializingMaster, setInitializingMaster] = useState(false);
  const [startingDream, setStartingDream] = useState(false);
  const [expandedChangeIds, setExpandedChangeIds] = useState<Readonly<Record<string, boolean>>>({});

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears unread Master Brain badge whenever the inspector is opened for an environment
  useEffect(() => {
    markMasterBrainChangesSeen(environmentId);
  }, [environmentId]);

  const masterThreads = selectActiveMasterThreads(threads, masterProject);
  const dreamThreads = masterProject
    ? threads
        .filter(
          (thread) =>
            thread.environmentId === environmentId &&
            thread.projectId === masterProject.id &&
            thread.archivedAt === null &&
            thread.lineage.sideChatKind === "dream",
        )
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    : [];

  const archivalQuery = useEnvironmentQuery(
    masterWorkspaceRoot !== null && tab === "brain"
      ? projectEnvironment.searchEntries({
          environmentId,
          input: {
            cwd: masterWorkspaceRoot,
            query: "memory/",
            limit: 50,
            kind: "file",
          },
        })
      : null,
  );

  const archivalFiles = (archivalQuery.data?.entries ?? [])
    .filter(
      (entry) =>
        entry.kind === "file" &&
        entry.path.startsWith("memory/") &&
        entry.path.toLowerCase().endsWith(".md"),
    )
    .sort((left, right) => left.path.localeCompare(right.path));

  const constitutionQuery = useEnvironmentQuery(
    masterWorkspaceRoot !== null && tab === "constitution"
      ? projectEnvironment.readFile({
          environmentId,
          input: {
            cwd: masterWorkspaceRoot,
            relativePath: MASTER_CONSTITUTION_PATH,
          },
        })
      : null,
  );

  const catalogQuery = useEnvironmentQuery(
    tab === "catalog"
      ? filesystemEnvironment.listMasterCatalog({
          environmentId,
          input: {},
        })
      : null,
  );

  const changeHistoryQuery = useEnvironmentQuery(
    tab === "changes"
      ? filesystemEnvironment.listMasterChangeHistory({
          environmentId,
          input: { limit: 100 },
        })
      : null,
  );

  const handleInitializeMaster = async () => {
    if (initializingMaster) return;
    setInitializingMaster(true);
    const result = await openMaster({ environmentId, input: {} });
    setInitializingMaster(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Could not initialize Master`,
        errorDisplayMessage(error, m) ?? gt`Please try again.`,
      );
    }
  };

  const handleCreateCatalogItem = async () => {
    if (!createKind || !masterWorkspaceRoot || creating) return;
    const title = createName.trim();
    if (!title) return;
    const dir = createKind === "workflow" ? "workflows" : "subagents";
    const fileName = slugifyMasterCatalogFileName(
      title,
      createKind === "workflow" ? "workflow" : "agent",
    );
    const relativePath = `${dir}/${fileName}`;
    const baseTemplate =
      createKind === "workflow" ? MASTER_WORKFLOW_TEMPLATE : MASTER_SUBAGENT_TEMPLATE;
    const contents = baseTemplate.replace("name: ", `name: ${title}`);

    setCreating(true);
    const result = await writeFile({
      environmentId,
      input: {
        cwd: masterWorkspaceRoot,
        relativePath,
        contents,
      },
    });
    setCreating(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Could not create item`,
          errorDisplayMessage(error, m) ?? gt`Please try again.`,
        );
      }
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setCreateKind(null);
    setCreateName("");
    setSelectedFile({
      relativePath,
      title,
      canDelete: true,
      initialEdit: true,
    });
  };

  const handleRunDream = async () => {
    if (startingDream || !canOperate) return;
    const activeDream = dreamThreads.find(
      (thread) =>
        thread.settledOverride !== "settled" &&
        (thread.settledOverride !== null || thread.settledAt === null),
    );
    if (activeDream) {
      openLinkedThread({
        environmentId: String(activeDream.environmentId),
        threadId: String(activeDream.id),
      });
      return;
    }
    const sourceMaster = masterThreads[0] ?? null;
    if (!sourceMaster) {
      Dialog.alert(
        gt`Master session required`,
        gt`Open a Master conversation first so Dream can consolidate its context.`,
      );
      return;
    }
    setStartingDream(true);
    await startSideChat(
      scopeThreadRef(sourceMaster.environmentId, sourceMaster.id),
      {
        text: DEFAULT_DREAM_PROMPT,
        attachments: [],
        draftAttachments: [],
        titleSeed: gt`Dream consolidation`,
      },
      {
        runtimeMode: sourceMaster.runtimeMode,
        modelSelection: sourceMaster.modelSelection,
        sideChatKind: "dream",
      },
    );
    setStartingDream(false);
  };

  const openChangeFile = (path: string) => {
    if (isMasterConstitutionRelativePath(path)) {
      setTab("constitution");
      return;
    }
    const target = resolveInitialFileTarget(path);
    if (target) setSelectedFile(target);
  };

  const toggleChangeExpanded = (id: string) => {
    void Haptics.selectionAsync();
    setExpandedChangeIds((current) => ({ ...current, [id]: !current[id] }));
  };

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Master Brain`}
        subtitle={serverConfig?.environment.label}
        onBack={() => navigation.goBack()}
        hideBottomBorder
      />
      <View className="border-b border-border-subtle px-4 pb-3 pt-1">
        <SegmentedControl
          size="compact"
          selected={tab}
          onSelect={(value) => {
            setTab(value);
            if (value === "changes") {
              markMasterBrainChangesSeen(environmentId);
            }
          }}
          options={[
            { value: "brain", label: gt`Brain` },
            { value: "constitution", label: gt`Rules` },
            { value: "catalog", label: gt`Catalog` },
            { value: "changes", label: gt`Changes` },
          ]}
        />
      </View>

      {masterWorkspaceRoot === null ? (
        <View className="flex-1 items-center justify-center px-6">
          <EmptyState
            title={gt`Master workspace not initialized`}
            detail={gt`Provision your Master Assistant workspace to inspect Brain memory, catalog items, and Dream history.`}
            action={
              <Button
                tone="primary"
                label={initializingMaster ? gt`Initializing…` : gt`Initialize Master`}
                disabled={initializingMaster}
                onPress={() => void handleInitializeMaster()}
              />
            }
          />
        </View>
      ) : (
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-5 px-4 pb-12 pt-4"
        >
          {tab === "brain" ? (
            <>
              <ListSection title={gt`Core Brain Gradient`}>
                {MASTER_BRAIN_GRADIENT_FILES.map((file) => (
                  <ListActionRow
                    key={file.path}
                    icon="doc.text"
                    label={file.fileName}
                    description={m(file.description)}
                    onPress={() =>
                      setSelectedFile({
                        relativePath: file.path,
                        title: file.fileName,
                        canDelete: false,
                      })
                    }
                  />
                ))}
              </ListSection>

              <ListSection title={gt`Archival Memory`}>
                {archivalQuery.isPending && archivalQuery.data === undefined ? (
                  <View className="flex-row items-center gap-2 px-4 py-3">
                    <AppActivityIndicator size="small" />
                    <Text className="text-sm text-foreground-muted">
                      <T>Loading archival notes…</T>
                    </Text>
                  </View>
                ) : archivalFiles.length === 0 ? (
                  <View className="px-4 py-3">
                    <Text className="text-sm text-foreground-muted">
                      <T>No archival notes under memory/ yet.</T>
                    </Text>
                  </View>
                ) : (
                  archivalFiles.map((entry) => {
                    const fileTitle = entry.path.slice("memory/".length);
                    return (
                      <ListActionRow
                        key={entry.path}
                        icon="doc.text"
                        label={fileTitle}
                        description={entry.path}
                        onPress={() =>
                          setSelectedFile({
                            relativePath: entry.path,
                            title: fileTitle,
                            canDelete: true,
                          })
                        }
                      />
                    );
                  })
                )}
              </ListSection>
            </>
          ) : null}

          {tab === "constitution" ? (
            <View className="gap-3">
              <View className="flex-row items-center justify-between px-1">
                <Text className="text-xs font-t3-medium uppercase tracking-wide text-foreground-muted">
                  {MASTER_CONSTITUTION_PATH}
                </Text>
                <Chip size="small" icon="eye" label={gt`Read-only`} />
              </View>
              <View className="rounded-2xl border border-border-subtle bg-grouped-card p-4">
                {constitutionQuery.isPending && constitutionQuery.data === undefined ? (
                  <View className="flex-row items-center gap-2 py-4">
                    <AppActivityIndicator size="small" />
                    <Text className="text-sm text-foreground-muted">
                      <T>Loading Constitution…</T>
                    </Text>
                  </View>
                ) : constitutionQuery.data?.contents ? (
                  <SelectableMarkdownText
                    markdown={constitutionQuery.data.contents}
                    textStyle={markdownStyles.nativeTextStyle}
                  />
                ) : (
                  <Text className="text-sm text-foreground-muted">
                    <T>No Constitution file found in this Master workspace.</T>
                  </Text>
                )}
              </View>
            </View>
          ) : null}

          {tab === "catalog" ? (
            <>
              <View className="flex-row items-center justify-between gap-2 px-1">
                <Text className="text-xs font-t3-medium uppercase tracking-wide text-foreground-muted">
                  <T>Workflows</T>
                </Text>
                {canWriteFiles ? (
                  <Button
                    label={gt`New workflow`}
                    tone="secondary"
                    size="compact"
                    onPress={() => {
                      setCreateName("");
                      setCreateKind("workflow");
                    }}
                  />
                ) : null}
              </View>
              <ListSection>
                {catalogQuery.isPending && catalogQuery.data === undefined ? (
                  <View className="flex-row items-center gap-2 px-4 py-3">
                    <AppActivityIndicator size="small" />
                    <Text className="text-sm text-foreground-muted">
                      <T>Loading catalog…</T>
                    </Text>
                  </View>
                ) : (catalogQuery.data?.workflows.length ?? 0) === 0 ? (
                  <View className="px-4 py-3">
                    <Text className="text-sm text-foreground-muted">
                      <T>No workflows defined yet.</T>
                    </Text>
                  </View>
                ) : (
                  catalogQuery.data!.workflows.map((workflow) => (
                    <ListActionRow
                      key={workflow.slug}
                      icon="doc.text"
                      label={workflow.name}
                      description={workflow.description || workflow.relativePath}
                      onPress={() =>
                        setSelectedFile({
                          relativePath: workflow.relativePath,
                          title: workflow.name,
                          canDelete: true,
                        })
                      }
                    />
                  ))
                )}
              </ListSection>

              <View className="flex-row items-center justify-between gap-2 px-1">
                <Text className="text-xs font-t3-medium uppercase tracking-wide text-foreground-muted">
                  <T>Subagents</T>
                </Text>
                {canWriteFiles ? (
                  <Button
                    label={gt`New subagent`}
                    tone="secondary"
                    size="compact"
                    onPress={() => {
                      setCreateName("");
                      setCreateKind("subagent");
                    }}
                  />
                ) : null}
              </View>
              <ListSection>
                {catalogQuery.isPending && catalogQuery.data === undefined ? (
                  <View className="flex-row items-center gap-2 px-4 py-3">
                    <AppActivityIndicator size="small" />
                    <Text className="text-sm text-foreground-muted">
                      <T>Loading catalog…</T>
                    </Text>
                  </View>
                ) : (catalogQuery.data?.subagents.length ?? 0) === 0 ? (
                  <View className="px-4 py-3">
                    <Text className="text-sm text-foreground-muted">
                      <T>No custom subagents defined yet.</T>
                    </Text>
                  </View>
                ) : (
                  catalogQuery.data!.subagents.map((subagent) => (
                    <ListActionRow
                      key={subagent.slug}
                      icon="robot"
                      label={subagent.name}
                      description={subagent.description || subagent.relativePath}
                      onPress={() =>
                        setSelectedFile({
                          relativePath: subagent.relativePath,
                          title: subagent.name,
                          canDelete: true,
                        })
                      }
                    />
                  ))
                )}
              </ListSection>
            </>
          ) : null}

          {tab === "changes" ? (
            <>
              <View className="rounded-2xl border border-border-subtle bg-grouped-card p-4">
                <View className="flex-row items-center justify-between gap-3">
                  <View className="min-w-0 flex-1">
                    <Text className="text-base font-t3-bold text-foreground">
                      <T>Dream Consolidation</T>
                    </Text>
                    <Text className="mt-0.5 text-xs text-foreground-muted">
                      <T>Review recent turns and distill durable updates into Master memory.</T>
                    </Text>
                  </View>
                  <Button
                    label={startingDream ? gt`Starting…` : gt`Run Dream`}
                    tone="primary"
                    size="compact"
                    disabled={startingDream || !canOperate}
                    onPress={() => void handleRunDream()}
                  />
                </View>
                {dreamThreads.length > 0 ? (
                  <View className="mt-3 gap-1 border-t border-border-subtle pt-3">
                    {dreamThreads.slice(0, 4).map((dream) => (
                      <Pressable
                        key={dream.id}
                        accessibilityRole="button"
                        onPress={() =>
                          openLinkedThread({
                            environmentId: String(dream.environmentId),
                            threadId: String(dream.id),
                          })
                        }
                        className="flex-row items-center gap-2 rounded-xl px-2 py-2 active:bg-foreground/5"
                      >
                        <SymbolView
                          name="moon"
                          size={14}
                          tintColorClassName="accent-primary-text"
                          type="monochrome"
                        />
                        <Text
                          className="min-w-0 flex-1 text-sm font-t3-medium text-foreground"
                          numberOfLines={1}
                        >
                          {dream.title}
                        </Text>
                        <SymbolView
                          name="chevron.right"
                          size={12}
                          tintColorClassName="accent-icon-muted"
                          type="monochrome"
                        />
                      </Pressable>
                    ))}
                  </View>
                ) : null}
              </View>

              <View className="gap-2">
                <Text className="px-1 text-xs font-t3-medium uppercase tracking-wide text-foreground-muted">
                  <T>Change History</T>
                </Text>
                {changeHistoryQuery.isPending && changeHistoryQuery.data === undefined ? (
                  <View className="flex-row items-center gap-2 px-4 py-4">
                    <AppActivityIndicator size="small" />
                    <Text className="text-sm text-foreground-muted">
                      <T>Loading change history…</T>
                    </Text>
                  </View>
                ) : (changeHistoryQuery.data?.entries.length ?? 0) === 0 ? (
                  <View className="rounded-2xl border border-border-subtle bg-grouped-card p-4">
                    <Text className="text-sm text-foreground-muted">
                      <T>No Brain changes recorded yet.</T>
                    </Text>
                  </View>
                ) : (
                  changeHistoryQuery.data!.entries.map((entry) => (
                    <ChangeHistoryCard
                      key={entry.id}
                      entry={entry}
                      expanded={expandedChangeIds[entry.id] === true}
                      onToggle={() => toggleChangeExpanded(entry.id)}
                      onOpenFile={openChangeFile}
                    />
                  ))
                )}
              </View>
            </>
          ) : null}
        </ScreenScrollView>
      )}

      {selectedFile && masterWorkspaceRoot ? (
        <MasterBrainFileSheet
          environmentId={environmentId}
          masterWorkspaceRoot={masterWorkspaceRoot}
          target={selectedFile}
          onClose={() => setSelectedFile(null)}
        />
      ) : null}

      {createKind !== null ? (
        <Sheet
          title={createKind === "workflow" ? gt`New workflow` : gt`New subagent`}
          onClose={() => setCreateKind(null)}
        >
          <View className="gap-4 p-4">
            <Text className="text-sm text-foreground-muted">
              {createKind === "workflow"
                ? gt`Give this workflow a name. It will be created from the template under workflows/.`
                : gt`Give this subagent a name. It will be created from the template under subagents/.`}
            </Text>
            <TextInput
              value={createName}
              onChangeText={setCreateName}
              placeholder={
                createKind === "workflow" ? gt`e.g. Release checklist` : gt`e.g. Security reviewer`
              }
              placeholderTextColorClassName="accent-placeholder"
              autoFocus
              className="rounded-xl border border-border-subtle bg-grouped-card px-3.5 py-3 text-base text-foreground"
            />
            <View className="flex-row justify-end gap-2">
              <Button label={gt`Cancel`} tone="secondary" onPress={() => setCreateKind(null)} />
              <Button
                label={creating ? gt`Creating…` : gt`Create`}
                tone="primary"
                disabled={creating || createName.trim().length === 0}
                onPress={() => void handleCreateCatalogItem()}
              />
            </View>
          </View>
        </Sheet>
      ) : null}
    </View>
  );
}

function ChangeHistoryCard(props: {
  readonly entry: MasterChangeHistoryEntry;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onOpenFile: (path: string) => void;
}) {
  const gt = useGT();
  const { entry } = props;
  const kindLabel =
    entry.kind === "dream" ? gt`Dream` : entry.kind === "turn" ? gt`Turn` : gt`Edit`;
  const kindIcon = entry.kind === "dream" ? "moon" : entry.kind === "turn" ? "brain" : "pencil";

  const totalAdditions = entry.files.reduce((sum, file) => sum + file.additions, 0);
  const totalDeletions = entry.files.reduce((sum, file) => sum + file.deletions, 0);
  const timestamp = new Date(entry.createdAt);
  const formattedTime = Number.isNaN(timestamp.getTime())
    ? entry.createdAt
    : timestamp.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });

  return (
    <View className="overflow-hidden rounded-2xl border border-border-subtle bg-grouped-card">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: props.expanded }}
        onPress={props.onToggle}
        className="flex-row items-start gap-2.5 px-3.5 py-3 active:bg-foreground/5"
      >
        <SymbolView
          name={kindIcon}
          size={15}
          tintColorClassName="accent-primary-text"
          type="monochrome"
        />
        <View className="min-w-0 flex-1">
          <View className="flex-row items-center gap-2">
            <Text className="text-xs font-t3-bold text-foreground">{kindLabel}</Text>
            <Text className="text-xs text-foreground-muted">{formattedTime}</Text>
            {totalAdditions > 0 || totalDeletions > 0 ? (
              <Text className="text-xs tabular-nums text-foreground-muted">
                {`+${totalAdditions} -${totalDeletions}`}
              </Text>
            ) : null}
          </View>
          {entry.summary ? (
            <Text
              className="mt-1 text-sm text-foreground"
              numberOfLines={props.expanded ? undefined : 2}
            >
              {entry.summary}
            </Text>
          ) : null}
          {entry.files.length > 0 ? (
            <View className="mt-2 flex-row flex-wrap gap-1.5">
              {entry.files.map((file) => (
                <Chip
                  key={file.path}
                  size="small"
                  label={`${file.path} (+${file.additions}/-${file.deletions})`}
                  onPress={() => props.onOpenFile(file.path)}
                />
              ))}
            </View>
          ) : null}
        </View>
        <SymbolView
          name="chevron.down"
          size={12}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
          style={{ transform: [{ rotate: props.expanded ? "0deg" : "-90deg" }] }}
        />
      </Pressable>

      {props.expanded && entry.files.some((file) => file.patch.trim().length > 0) ? (
        <View className="gap-3 border-t border-border-subtle px-3.5 py-3">
          {entry.files.map((file) =>
            file.patch.trim().length > 0 ? (
              <View key={file.path} className="gap-1">
                <Text className="text-xs font-t3-medium text-foreground-secondary">
                  {file.path}
                </Text>
                <View className="rounded-xl bg-screen p-2.5">
                  <Text
                    selectable
                    className="text-xs leading-4 text-foreground-secondary"
                    style={{ fontFamily: "monospace" }}
                  >
                    {file.patch.trim()}
                  </Text>
                </View>
              </View>
            ) : null,
          )}
        </View>
      ) : null}
    </View>
  );
}
