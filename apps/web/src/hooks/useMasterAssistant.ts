import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { availableMasterWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useRouter } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { useContext, useState } from "react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import {
  groupMasterDerivedThreads,
  selectMasterDerivedThreads,
  selectMasterThreads,
  selectRecentMasterThread,
} from "~/lib/chatThreadActions";
import { readThreadShells, useProjects, useQuietThreadShells } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useNewThreadHandler } from "./useHandleNewThread";

function useMasterAssistantBase() {
  const m = useMessages();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projects = useProjects();
  const registry = useContext(RegistryContext);
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const [isOpening, setIsOpening] = useState(false);

  const masterWorkspaceRootFor = (environmentId: EnvironmentId | null): string | null => {
    if (environmentId === null) return null;
    const entry = environments.find((candidate) => candidate.environmentId === environmentId);
    return availableMasterWorkspaceRoot(entry?.connection.phase, entry?.serverConfig);
  };

  const masterEnvironmentId: EnvironmentId | null = (() => {
    if (primaryEnvironmentId !== null && masterWorkspaceRootFor(primaryEnvironmentId) !== null) {
      return primaryEnvironmentId;
    }
    const offering = environments.filter(
      (entry) => availableMasterWorkspaceRoot(entry.connection.phase, entry.serverConfig) !== null,
    );
    return offering[0]?.environmentId ?? null;
  })();

  const masterWorkspaceRoot = masterWorkspaceRootFor(masterEnvironmentId);

  const masterProjectKeys = new Set<string>();
  let masterProject: EnvironmentProject | null = null;
  for (const project of projects) {
    if (project.isMaster) {
      masterProjectKeys.add(`${project.environmentId}:${project.id}`);
      if (project.environmentId === masterEnvironmentId && masterProject === null) {
        masterProject = project;
      }
    }
  }

  const ensureMasterProject = async (): Promise<EnvironmentProject | null> => {
    if (masterProject !== null) return masterProject;
    if (masterEnvironmentId === null) return null;
    const command = projectEnvironment.openMaster;
    const result = await runAtomCommand(
      registry,
      command,
      { environmentId: masterEnvironmentId, input: {} },
      { label: command.label, reportFailure: false, reportDefect: true },
    );
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not open Master")),
            description:
              thrownErrorMessage(squashAtomCommandFailure(result), m) ??
              m(msg("An error occurred.")),
          }),
        );
      }
      return null;
    }
    return result.value;
  };

  const createNewMaster = async (): Promise<void> => {
    if (masterEnvironmentId === null || isOpening) return;
    setIsOpening(true);
    const targetProject = await ensureMasterProject();
    if (targetProject === null) {
      setIsOpening(false);
      return;
    }
    await handleNewThread(scopeProjectRef(targetProject.environmentId, targetProject.id), {
      activeWorkspace: null,
      envMode: "local",
    });
    setIsOpening(false);
  };

  const openMasterThread = async (existingMasterThread: EnvironmentThreadShell | null) => {
    if (masterEnvironmentId === null || isOpening) return;
    if (existingMasterThread !== null) {
      await router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(
          scopeThreadRef(existingMasterThread.environmentId, existingMasterThread.id),
        ),
      });
      return;
    }
    await createNewMaster();
  };

  return {
    masterEnvironmentId,
    masterWorkspaceRoot,
    masterProject,
    masterProjectKeys,
    isOpening,
    openMasterThread,
    createNewMaster,
  };
}

/** Lightweight hook for action-only callers (e.g. CommandPalette) that reads thread shells lazily on click. */
export function useMasterAssistantAction() {
  const { masterEnvironmentId, masterProject, isOpening, openMasterThread, createNewMaster } =
    useMasterAssistantBase();
  const openMaster = async (): Promise<void> => {
    const masterThread = selectRecentMasterThread(readThreadShells(), masterProject);
    await openMasterThread(masterThread);
  };
  return {
    masterEnvironmentId,
    isOpening,
    openMaster,
    createNewMaster,
  };
}

export function useMasterAssistant() {
  const base = useMasterAssistantBase();
  const threads = useQuietThreadShells();

  const masterThreads: ReadonlyArray<EnvironmentThreadShell> = selectMasterThreads(
    threads,
    base.masterProject,
  );
  const masterThread: EnvironmentThreadShell | null = selectRecentMasterThread(
    threads,
    base.masterProject,
  );
  const masterDerivedThreads = selectMasterDerivedThreads(threads, {
    masterProjectKeys: base.masterProjectKeys,
    masterThreadKey: null,
  });
  const { byMasterKey: masterDerivedThreadsByMasterKey, orphaned: orphanMasterDerivedThreads } =
    groupMasterDerivedThreads(masterThreads, masterDerivedThreads);

  const openMaster = async (preferredThread?: EnvironmentThreadShell | null): Promise<void> => {
    await base.openMasterThread(preferredThread ?? masterThread);
  };

  return {
    masterEnvironmentId: base.masterEnvironmentId,
    masterWorkspaceRoot: base.masterWorkspaceRoot,
    masterProject: base.masterProject,
    masterProjectKeys: base.masterProjectKeys,
    masterThreads,
    masterThread,
    masterDerivedThreadsByMasterKey,
    orphanMasterDerivedThreads,
    isOpening: base.isOpening,
    openMaster,
    createNewMaster: base.createNewMaster,
  };
}
