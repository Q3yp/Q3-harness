import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { toolGroupAction } from "@t3tools/client-runtime/work-log/presentation";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { MasterChangeHistoryEntry } from "@t3tools/contracts/master";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import {
  classifyMasterManagedPath,
  resolveMasterRelativePath,
  type MasterManagedFileClassification,
} from "@t3tools/shared/masterPaths";
import { collectToolFilePaths } from "@t3tools/shared/toolActivity";
import { msg, type Msg } from "gt-react-native";

import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";

export interface MasterBrainFileDescriptor {
  readonly path: string;
  readonly fileName: string;
  readonly description: string | Msg;
}

export const MASTER_BRAIN_GRADIENT_FILES: ReadonlyArray<MasterBrainFileDescriptor> = [
  {
    path: "SOUL.md",
    fileName: "SOUL.md",
    description: msg("Identity, persona, and worldview"),
  },
  {
    path: "AGENT.md",
    fileName: "AGENT.md",
    description: msg("Operating principles and behavior"),
  },
  {
    path: "USER.md",
    fileName: "USER.md",
    description: msg("Understanding the user and preferences"),
  },
  {
    path: "INTERACTIONS.md",
    fileName: "INTERACTIONS.md",
    description: msg("Communication style and collaboration norms"),
  },
  {
    path: "MEMORY.md",
    fileName: "MEMORY.md",
    description: msg("Long-term memory index and durable facts"),
  },
];

export const MASTER_CONSTITUTION_PATH = "constitution/CONSTITUTION.md";

export const MASTER_SUBAGENT_TEMPLATE = `---
name: 
description: 
isolation: shared
readOnly: true
---

`;

export const MASTER_WORKFLOW_TEMPLATE = `---
name: 
description: 
subagents: []
---

1. 
`;

export function slugifyMasterCatalogFileName(title: string, prefix: "agent" | "workflow"): string {
  const asciiSlug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42);
  if (asciiSlug.length >= 3) {
    return `${prefix}_${asciiSlug}.md`;
  }
  const now = new Date();
  const datePart = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  const suffix = Math.random().toString(36).slice(2, 7);
  return `${prefix}_${datePart}_${suffix}.md`;
}

export function isThreadSettled(
  thread: Pick<EnvironmentThreadShell, "settledOverride" | "settledAt">,
): boolean {
  return (
    thread.settledOverride === "settled" ||
    (thread.settledOverride === null && thread.settledAt !== null)
  );
}

export function masterProjectKeySet(
  projects: ReadonlyArray<EnvironmentProject>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const project of projects) {
    if (project.isMaster === true) {
      keys.add(scopedProjectKey(project.environmentId, project.id));
    }
  }
  return keys;
}

export function isMasterThreadShell(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId">,
  masterProjectKeys: ReadonlySet<string>,
): boolean {
  return masterProjectKeys.has(scopedProjectKey(thread.environmentId, thread.projectId));
}

export function isMasterDerivedChildShell(
  thread: EnvironmentThreadShell,
  masterProjectKeys: ReadonlySet<string>,
): boolean {
  return (
    thread.launchedByMaster === true &&
    thread.createdBy !== "user" &&
    !isMasterThreadShell(thread, masterProjectKeys)
  );
}

export function selectActiveMasterThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  masterProject: EnvironmentProject | null,
): ReadonlyArray<EnvironmentThreadShell> {
  if (!masterProject) return [];
  return threads
    .filter(
      (thread) =>
        thread.environmentId === masterProject.environmentId &&
        thread.projectId === masterProject.id &&
        thread.archivedAt === null &&
        !isThreadSettled(thread) &&
        isListedThreadLineage(thread.lineage),
    )
    .sort((left, right) => {
      const leftMcp = String(left.id).startsWith("thread:mcp:") ? 1 : 0;
      const rightMcp = String(right.id).startsWith("thread:mcp:") ? 1 : 0;
      if (leftMcp !== rightMcp) return leftMcp - rightMcp;
      return left.createdAt.localeCompare(right.createdAt);
    });
}

export function selectMasterDerivedThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  masterProjectKeys: ReadonlySet<string>,
): ReadonlyArray<EnvironmentThreadShell> {
  return threads
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        !isThreadSettled(thread) &&
        isListedThreadLineage(thread.lineage) &&
        isMasterDerivedChildShell(thread, masterProjectKeys),
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export function groupMasterDerivedThreads(
  masterThreads: ReadonlyArray<EnvironmentThreadShell>,
  derivedThreads: ReadonlyArray<EnvironmentThreadShell>,
): {
  readonly byMasterKey: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>;
  readonly orphaned: ReadonlyArray<EnvironmentThreadShell>;
} {
  const byMasterKey = new Map<string, EnvironmentThreadShell[]>();
  const masterKeyById = new Map<string, string>();
  const masterKeyByGroupId = new Map<string, string>();
  for (const master of masterThreads) {
    const key = scopedThreadKey(master.environmentId, master.id);
    byMasterKey.set(key, []);
    masterKeyById.set(`${master.environmentId}:${master.id}`, key);
    if (master.group?.id) {
      masterKeyByGroupId.set(`${master.environmentId}:${master.group.id}`, key);
    }
  }
  const primaryMasterKey =
    masterThreads[0] !== undefined
      ? scopedThreadKey(masterThreads[0].environmentId, masterThreads[0].id)
      : null;
  const orphaned: EnvironmentThreadShell[] = [];

  for (const child of derivedThreads) {
    const directOwner = child.launchedByMasterThreadId
      ? masterKeyById.get(`${child.environmentId}:${child.launchedByMasterThreadId}`)
      : undefined;
    const groupOwner =
      directOwner ??
      (child.group?.id
        ? masterKeyByGroupId.get(`${child.environmentId}:${child.group.id}`)
        : undefined);
    const ownerKey = groupOwner ?? primaryMasterKey;
    if (ownerKey && byMasterKey.has(ownerKey)) {
      byMasterKey.get(ownerKey)!.push(child);
    } else {
      orphaned.push(child);
    }
  }
  return { byMasterKey, orphaned };
}

export function countUnreadMasterBrainChanges(
  entries: ReadonlyArray<MasterChangeHistoryEntry>,
  seenAtMs: number,
): { readonly count: number; readonly latestAtMs: number } {
  let count = 0;
  let latestAtMs = 0;
  for (const entry of entries) {
    if (entry.kind === "edit" || entry.files.length === 0) continue;
    const timestamp = Date.parse(entry.createdAt);
    if (!Number.isFinite(timestamp)) continue;
    if (timestamp > latestAtMs) latestAtMs = timestamp;
    if (timestamp > seenAtMs) count += 1;
  }
  return { count, latestAtMs };
}

export interface MasterMemoryUpdate extends MasterManagedFileClassification {
  readonly diffStr?: string;
}

const WRITE_TOOL_NAME_PATTERN =
  /(write|edit|patch|create|update|save|append|replace|delete|remove)/i;

export function collectMasterMemoryUpdatesByRun(
  feed: ReadonlyArray<ThreadFeedEntry>,
  masterWorkspaceRoot: string | null | undefined,
): ReadonlyMap<RunId, ReadonlyArray<MasterMemoryUpdate>> {
  const byRun = new Map<RunId, MasterMemoryUpdate[]>();
  if (!masterWorkspaceRoot) return byRun;

  for (const entry of feed) {
    if (entry.type !== "activity-group") continue;
    for (const activity of entry.activities) {
      const work = activity.workEntry;
      const runId = activity.runId;
      if (runId === null) continue;
      const action = toolGroupAction(work);
      if (
        action === "read" ||
        action === "file-search" ||
        action === "code-search" ||
        action === "search"
      ) {
        continue;
      }
      let rawPaths: ReadonlyArray<string> = [];
      if (work.changedFiles && work.changedFiles.length > 0) {
        rawPaths = work.changedFiles;
      } else if (
        work.structuredPayload?.type === "dynamic_tool" &&
        work.structuredPayload.toolName !== null &&
        WRITE_TOOL_NAME_PATTERN.test(work.structuredPayload.toolName)
      ) {
        rawPaths = collectToolFilePaths({ input: work.structuredPayload.input });
      } else if (
        action === "edit" &&
        work.toolData !== null &&
        typeof work.toolData === "object" &&
        !Array.isArray(work.toolData)
      ) {
        rawPaths = collectToolFilePaths(work.toolData as Record<string, unknown>);
      }
      if (rawPaths.length === 0) continue;

      const diffStr =
        work.structuredPayload?.type === "file_change" &&
        typeof work.structuredPayload.diffStr === "string" &&
        work.structuredPayload.diffStr.trim().length > 0
          ? work.structuredPayload.diffStr
          : undefined;

      for (const rawPath of rawPaths) {
        const relative = resolveMasterRelativePath(rawPath, masterWorkspaceRoot);
        if (relative === null) continue;
        const classified = classifyMasterManagedPath(relative);
        if (classified === null) continue;
        const next: MasterMemoryUpdate =
          diffStr !== undefined ? { ...classified, diffStr } : classified;
        const existing: MasterMemoryUpdate[] = byRun.get(runId) ?? [];
        const matchIndex = existing.findIndex(
          (candidate) => candidate.filePath.toLowerCase() === next.filePath.toLowerCase(),
        );
        if (matchIndex === -1) {
          existing.push(next);
          byRun.set(runId, existing);
        } else if (diffStr !== undefined && existing[matchIndex]?.diffStr === undefined) {
          existing[matchIndex] = next;
        }
      }
    }
  }
  return byRun;
}
