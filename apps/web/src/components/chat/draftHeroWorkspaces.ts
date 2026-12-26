import type {
  AgentWorkspaceSummary,
  ThreadActiveWorkspace,
} from "@t3tools/contracts/agentWorkspace";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { flattenEntriesByAgentWorkspace, workspacePathsEqual } from "~/lib/agentWorkspaces";
import type { SidebarProjectPickerEntry } from "~/sidebarProjectGrouping";

const WORKSPACE_ITEM_PREFIX = "workspace:";

export interface DraftHeroPickerItem {
  readonly value: string;
  readonly label: string;
  readonly kind: "no-project" | "workspace" | "project" | "add-project";
  readonly description?: string | undefined;
  readonly nestedUnderWorkspace?: boolean | undefined;
  readonly workspacePath?: string | undefined;
  readonly parentWorkspacePath?: string | undefined;
  readonly parentWorkspaceName?: string | undefined;
  readonly childCount?: number | undefined;
}

export function buildDraftHeroWorkspaceGroups(input: {
  readonly entries: ReadonlyArray<SidebarProjectPickerEntry>;
  readonly workspaces: ReadonlyArray<AgentWorkspaceSummary>;
  readonly workspaceEnvironmentId: EnvironmentId | null;
}): {
  readonly items: ReadonlyArray<DraftHeroPickerItem>;
  readonly workspaceByItemValue: ReadonlyMap<string, AgentWorkspaceSummary>;
} {
  const workspaceByItemValue = new Map<string, AgentWorkspaceSummary>(
    input.workspaces.map((workspace) => [`${WORKSPACE_ITEM_PREFIX}${workspace.path}`, workspace]),
  );
  const { items } = flattenEntriesByAgentWorkspace({
    entries: input.entries,
    workspaces: input.workspaces,
    getPath: (entry) =>
      entry.targetProject.environmentId === input.workspaceEnvironmentId
        ? entry.targetProject.workspaceRoot
        : null,
    mapWorkspace: (workspace, _exactEntry, childCount): DraftHeroPickerItem => ({
      value: `${WORKSPACE_ITEM_PREFIX}${workspace.path}`,
      label: workspace.name,
      kind: "workspace",
      description: workspace.description,
      workspacePath: workspace.path,
      childCount,
    }),
    mapEntry: (entry, nestedUnderWorkspace, parentWorkspace): DraftHeroPickerItem => ({
      value: entry.group.projectKey,
      label: entry.group.displayName,
      kind: "project",
      ...(nestedUnderWorkspace ? { nestedUnderWorkspace: true } : {}),
      ...(parentWorkspace
        ? {
            parentWorkspacePath: parentWorkspace.path,
            parentWorkspaceName: parentWorkspace.name,
          }
        : {}),
    }),
  });
  return { items, workspaceByItemValue };
}

export function filterDraftHeroPickerItems(input: {
  readonly items: ReadonlyArray<DraftHeroPickerItem>;
  readonly search: string;
  readonly addProjectValue: string;
  readonly expandedWorkspacePaths: ReadonlySet<string>;
  readonly contains: (
    item: DraftHeroPickerItem,
    query: string,
    getText: (candidate: DraftHeroPickerItem) => string,
  ) => boolean;
}): ReadonlyArray<DraftHeroPickerItem> {
  if (input.search.length === 0) {
    return input.items.filter(
      (item) =>
        !item.nestedUnderWorkspace ||
        (item.parentWorkspacePath !== undefined &&
          input.expandedWorkspacePaths.has(item.parentWorkspacePath)),
    );
  }
  return input.items.filter(
    (item) =>
      item.value !== input.addProjectValue &&
      (input.contains(item, input.search, (candidate) => candidate.label) ||
        (item.description !== undefined &&
          input.contains(item, input.search, (candidate) => candidate.description ?? "")) ||
        (item.parentWorkspaceName !== undefined &&
          input.contains(item, input.search, (candidate) => candidate.parentWorkspaceName ?? ""))),
  );
}

export function resolveActiveWorkspacePickerValue(
  draftActiveWorkspace: ThreadActiveWorkspace | null,
  workspaces: ReadonlyArray<AgentWorkspaceSummary>,
): string | null {
  if (!draftActiveWorkspace) return null;
  const matched = workspaces.find((workspace) =>
    workspacePathsEqual(workspace.path, draftActiveWorkspace.path),
  );
  return matched ? `${WORKSPACE_ITEM_PREFIX}${matched.path}` : null;
}
