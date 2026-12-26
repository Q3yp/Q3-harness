import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { availableMasterWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { useServerConfigs } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceState } from "../../state/workspace";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { hydrateMasterBrainSeenAt, masterBrainSeenAtByEnvAtom } from "./masterChangeBadge";
import {
  countUnreadMasterBrainChanges,
  groupMasterDerivedThreads,
  masterProjectKeySet,
  selectActiveMasterThreads,
  selectMasterDerivedThreads,
} from "./masterHelpers";

export function useMasterAssistant(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly onOpenThread?: (target: {
    readonly environmentId: string;
    readonly threadId: string;
  }) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const { environments } = useWorkspaceState();
  const serverConfigs = useServerConfigs();
  const openMasterProject = useAtomCommand(projectEnvironment.openMaster, {
    reportFailure: false,
  });
  const [provisioning, setProvisioning] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates persisted Master Brain seen timestamps once on mount
  useEffect(() => {
    void hydrateMasterBrainSeenAt();
  }, []);

  const masterProjectKeys = masterProjectKeySet(input.projects);

  const pickMasterEnvironment = (): {
    readonly environmentId: EnvironmentId;
    readonly masterWorkspaceRoot: string | null;
  } | null => {
    const candidates =
      input.selectedEnvironmentId !== null
        ? environments.filter((env) => env.environmentId === input.selectedEnvironmentId)
        : environments;

    for (const env of candidates) {
      const root = availableMasterWorkspaceRoot(
        env.connectionState,
        serverConfigs.get(env.environmentId),
      );
      if (root !== null) {
        return { environmentId: env.environmentId, masterWorkspaceRoot: root };
      }
    }
    const existingMasterProject = input.projects.find(
      (project) =>
        project.isMaster === true &&
        (input.selectedEnvironmentId === null ||
          project.environmentId === input.selectedEnvironmentId),
    );
    if (existingMasterProject) {
      return {
        environmentId: existingMasterProject.environmentId,
        masterWorkspaceRoot:
          serverConfigs.get(existingMasterProject.environmentId)?.masterWorkspaceRoot ??
          existingMasterProject.workspaceRoot,
      };
    }
    return null;
  };

  const target = pickMasterEnvironment();
  const masterEnvironmentId = target?.environmentId ?? null;
  const masterWorkspaceRoot = target?.masterWorkspaceRoot ?? null;
  const masterProject =
    masterEnvironmentId === null
      ? null
      : (input.projects.find(
          (project) => project.environmentId === masterEnvironmentId && project.isMaster === true,
        ) ?? null);

  const masterThreads = selectActiveMasterThreads(input.threads, masterProject);
  const derivedThreads = selectMasterDerivedThreads(input.threads, masterProjectKeys);
  const { byMasterKey: derivedByMasterKey, orphaned: orphanedDerived } = groupMasterDerivedThreads(
    masterThreads,
    derivedThreads,
  );

  const changeHistoryQuery = useEnvironmentQuery(
    masterEnvironmentId !== null && masterWorkspaceRoot !== null
      ? filesystemEnvironment.listMasterChangeHistory({
          environmentId: masterEnvironmentId,
          input: { limit: 100 },
        })
      : null,
  );
  const seenAtByEnv = useAtomValue(masterBrainSeenAtByEnvAtom);
  const seenAtMs =
    masterEnvironmentId !== null ? (seenAtByEnv[String(masterEnvironmentId)] ?? 0) : 0;
  const { count: unreadBrainChangeCount } = countUnreadMasterBrainChanges(
    changeHistoryQuery.data?.entries ?? [],
    seenAtMs,
  );

  const ensureMasterAndOpenDraft = async () => {
    if (masterEnvironmentId === null || provisioning) return;
    let project = masterProject;
    if (!project) {
      setProvisioning(true);
      const result = await openMasterProject({
        environmentId: masterEnvironmentId,
        input: {},
      });
      setProvisioning(false);
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Could not open Master Assistant`,
          errorDisplayMessage(error, m) ?? gt`The Master workspace could not be initialized.`,
        );
        return;
      }
      project = result.value;
    }
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          requestId: uuidv4(),
          environmentId: String(project.environmentId),
          projectId: String(project.id),
          title: project.title,
        },
      },
    });
  };

  const openPrimaryMaster = () => {
    const primary = masterThreads[0];
    if (primary) {
      const target = {
        environmentId: String(primary.environmentId),
        threadId: String(primary.id),
      };
      if (input.onOpenThread) {
        input.onOpenThread(target);
      } else {
        selectDetail({ name: "Thread", params: target });
      }
      return;
    }
    void ensureMasterAndOpenDraft();
  };

  const startNewMasterSession = () => {
    void ensureMasterAndOpenDraft();
  };

  const openMasterBrain = (options?: {
    readonly initialTab?: "brain" | "constitution" | "catalog" | "changes";
    readonly initialFilePath?: string;
  }) => {
    if (masterEnvironmentId === null) return;
    navigation.navigate("MasterBrain", {
      environmentId: String(masterEnvironmentId),
      ...(options?.initialTab ? { initialTab: options.initialTab } : {}),
      ...(options?.initialFilePath ? { initialFilePath: options.initialFilePath } : {}),
    });
  };

  return {
    masterEnvironmentId,
    masterWorkspaceRoot,
    masterProject,
    masterProjectKeys,
    masterThreads,
    derivedByMasterKey,
    orphanedDerived,
    unreadBrainChangeCount,
    provisioning,
    openPrimaryMaster,
    startNewMasterSession,
    openMasterBrain,
  };
}
