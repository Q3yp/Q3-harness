import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type {
  AgentWorkspaceSummary,
  ThreadActiveWorkspace,
} from "@t3tools/contracts/agentWorkspace";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { activeWorkspaceFromSummary, findExactAgentWorkspaceProject } from "~/lib/agentWorkspaces";
import { useProjects } from "~/state/entities";
import type { Project } from "~/types";
import { useNewThreadHandler } from "./useHandleNewThread";
import { useScratchProject } from "./useScratchProject";
import { useStableCallback } from "./useStableCallback";

export interface StartAgentWorkspaceThreadOptions {
  /** Custom target handler (e.g. moving an existing draft before falling back to a new draft). */
  readonly openTarget?: (
    project: Project,
    options: {
      readonly activeWorkspace: ThreadActiveWorkspace;
      readonly envMode?: "local";
    },
  ) => Promise<void> | void;
  /** Checked after resolving the scratch project asynchronously; return false to abort stale work. */
  readonly shouldContinue?: () => boolean;
  /** Reuse an already-active scratch project instead of re-opening it when no exact project matches. */
  readonly existingScratchProject?: Project | null;
}

/**
 * Starts a new draft thread rooted in an Agent Workspace, preferring an exact registered
 * project match and falling back to the environment's Scratch project.
 */
export function useStartAgentWorkspaceThread() {
  const projects = useProjects();
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();

  return useStableCallback(
    async (
      workspace: Pick<AgentWorkspaceSummary, "name" | "path">,
      environmentId: EnvironmentId | null,
      options?: StartAgentWorkspaceThreadOptions,
    ): Promise<boolean> => {
      if (environmentId === null) return false;
      const nextWorkspace = activeWorkspaceFromSummary(workspace);
      const exactProject = findExactAgentWorkspaceProject(projects, environmentId, workspace.path);
      if (exactProject) {
        if (options?.openTarget) {
          await options.openTarget(exactProject, { activeWorkspace: nextWorkspace });
        } else {
          await handleNewThread(scopeProjectRef(exactProject.environmentId, exactProject.id), {
            activeWorkspace: nextWorkspace,
          });
        }
        return true;
      }
      const scratchProject =
        options?.existingScratchProject ?? (await openScratchProject(environmentId));
      if (
        !options?.existingScratchProject &&
        options?.shouldContinue &&
        !options.shouldContinue()
      ) {
        return false;
      }
      if (scratchProject) {
        if (options?.openTarget) {
          await options.openTarget(scratchProject, {
            activeWorkspace: nextWorkspace,
            envMode: "local",
          });
        } else {
          await handleNewThread(scopeProjectRef(scratchProject.environmentId, scratchProject.id), {
            activeWorkspace: nextWorkspace,
            envMode: "local",
          });
        }
        return true;
      }
      return false;
    },
  );
}
