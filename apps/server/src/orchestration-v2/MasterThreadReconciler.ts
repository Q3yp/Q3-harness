import {
  CommandId,
  isListedThreadLineage,
  TrimmedNonEmptyString,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import type * as MasterAssistantService from "../workspace/MasterAssistantService.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

export function isThreadSettled(thread: {
  readonly settledOverride: "settled" | "active" | null;
  readonly settledAt: DateTime.Utc | null;
}): boolean {
  return (
    thread.settledOverride === "settled" ||
    (thread.settledOverride === null && thread.settledAt !== null)
  );
}

function selectCanonicalMasterThreadRow<
  T extends { readonly id: ThreadId; readonly createdAt: DateTime.Utc },
>(threads: ReadonlyArray<T>): T | null {
  if (threads.length === 0) return null;
  return (
    threads.toSorted((left, right) => {
      const leftMcp = left.id.startsWith("thread:mcp:") ? 1 : 0;
      const rightMcp = right.id.startsWith("thread:mcp:") ? 1 : 0;
      if (leftMcp !== rightMcp) return leftMcp - rightMcp;
      const createdDiff =
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt);
      if (createdDiff !== 0) return createdDiff;
      return left.id.localeCompare(right.id);
    })[0] ?? null
  );
}

export function makeMasterThreadReconciler(deps: {
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly masterAssistant: MasterAssistantService.MasterAssistantService["Service"] | undefined;
  readonly managedFolders: ManagedProjectFolders.ManagedProjectFolders["Service"] | undefined;
  readonly resolveMasterProjectId: () => Effect.Effect<ProjectId | null>;
}) {
  const { orchestrator, projections, masterAssistant, managedFolders, resolveMasterProjectId } =
    deps;

  const findCanonicalMasterThreadId = Effect.fn(
    "MasterAssistantRuntime.findCanonicalMasterThreadId",
  )(function* (masterProjectId: ProjectId) {
    const index = yield* projections.listActiveShellIndex().pipe(Effect.orElseSucceed(() => []));
    const listedIds = index
      .filter(
        (entry) => entry.projectId === masterProjectId && isListedThreadLineage(entry.lineage),
      )
      .map((entry) => entry.id);
    if (listedIds.length === 0) return null;
    const rows = (yield* Effect.forEach(listedIds, (threadId) =>
      projections.getThread(threadId).pipe(Effect.option),
    )).flatMap((option) =>
      Option.isSome(option) && option.value.deletedAt === null && option.value.archivedAt === null
        ? [option.value]
        : [],
    );
    return selectCanonicalMasterThreadRow(rows);
  });

  const reconcile: Effect.Effect<void> = Effect.gen(function* () {
    const masterProjectId = yield* resolveMasterProjectId();
    if (masterProjectId === null) return;
    if (masterAssistant !== undefined) {
      yield* masterAssistant.ensureMasterProject.pipe(Effect.ignore);
    }

    const index = yield* projections.listActiveShellIndex().pipe(Effect.orElseSucceed(() => []));
    const masterEntries = index.filter((entry) => entry.projectId === masterProjectId);
    const listedEntries = masterEntries.filter((entry) => isListedThreadLineage(entry.lineage));
    if (listedEntries.length === 0) return;

    const listedRows = (yield* Effect.forEach(listedEntries, (entry) =>
      projections.getThread(entry.id).pipe(Effect.option),
    )).flatMap((option) =>
      Option.isSome(option) && option.value.deletedAt === null && option.value.archivedAt === null
        ? [option.value]
        : [],
    );
    const canonical = selectCanonicalMasterThreadRow(listedRows);
    if (canonical === null) return;

    if (isThreadSettled(canonical)) {
      yield* orchestrator
        .dispatch({
          type: "thread.unsettle",
          commandId: CommandId.make(`command:master-reconcile:unsettle:${canonical.id}`),
          threadId: canonical.id,
          reason: "user",
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to unsettle permanent Master thread", {
              threadId: canonical.id,
              cause: Cause.pretty(cause),
            }),
          ),
        );
    }

    // Include both stranded roots and orphaned children whose parent already moved out of Master.
    const strandedEntries = masterEntries.filter(
      (entry) => entry.id !== canonical.id && entry.lineage.rootThreadId !== canonical.id,
    );
    if (strandedEntries.length === 0 || managedFolders === undefined) return;

    const scratch = yield* managedFolders.ensureScratchProject.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not ensure Scratch project while moving stranded Master threads", {
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(null)),
      ),
    );
    if (scratch === null) return;

    const families = new Map<ThreadId, Array<(typeof strandedEntries)[number]>>();
    for (const entry of strandedEntries) {
      const rootId = entry.lineage.rootThreadId;
      const list = families.get(rootId) ?? [];
      list.push(entry);
      families.set(rootId, list);
    }

    for (const [rootId, familyEntries] of families) {
      const rootInMaster = familyEntries.find((entry) => entry.id === rootId);
      const rootRow = Option.getOrNull(yield* projections.getThread(rootId).pipe(Effect.option));
      const rootAlreadyMoved =
        rootInMaster === undefined &&
        rootRow !== null &&
        rootRow.deletedAt === null &&
        rootRow.projectId !== masterProjectId;

      const targetProjectId = rootAlreadyMoved ? rootRow.projectId : scratch.projectId;
      let targetWorktreePath: typeof TrimmedNonEmptyString.Type | null | undefined = undefined;
      if (rootAlreadyMoved) {
        targetWorktreePath = rootRow.worktreePath;
      } else {
        const existingWorktree = rootRow?.worktreePath ?? null;
        const pointsInsideMaster =
          existingWorktree !== null &&
          masterAssistant !== undefined &&
          (yield* masterAssistant
            .isMasterPath(existingWorktree)
            .pipe(Effect.orElseSucceed(() => false)));
        if (existingWorktree !== null && !pointsInsideMaster) {
          targetWorktreePath = existingWorktree;
        } else {
          const allocated = Option.getOrNull(
            yield* managedFolders
              .folderForThread({
                projectId: scratch.projectId,
                threadId: rootId,
                text: rootRow?.title ?? rootId,
              })
              .pipe(Effect.orElseSucceed(() => Option.none<string>())),
          );
          targetWorktreePath =
            allocated !== null && allocated.trim().length > 0
              ? TrimmedNonEmptyString.make(allocated.trim())
              : null;
        }
      }

      // Move the root first so children remain consistent with their root project.
      const ordered = [
        ...familyEntries.filter((entry) => entry.id === rootId),
        ...familyEntries.filter((entry) => entry.id !== rootId),
      ];
      for (const entry of ordered) {
        yield* orchestrator
          .dispatch({
            type: "thread.project.reassign",
            commandId: CommandId.make(`command:master-reconcile:reassign:${entry.id}`),
            threadId: entry.id,
            projectId: targetProjectId,
            ...(targetWorktreePath === undefined ? {} : { worktreePath: targetWorktreePath }),
            ...(entry.id === rootId && isListedThreadLineage(entry.lineage)
              ? { launchedByMaster: true }
              : {}),
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Skipped moving stranded Master thread", {
                threadId: entry.id,
                cause: Cause.pretty(cause),
              }),
            ),
          );
      }
    }
  }).pipe(Effect.withSpan("MasterAssistantRuntime.reconcile"));

  return {
    findCanonicalMasterThreadId,
    reconcile,
  };
}
