import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as MasterAssistantService from "../workspace/MasterAssistantService.ts";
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

function selectFallbackMasterThreadRow<
  T extends {
    readonly id: ThreadId;
    readonly createdAt: DateTime.Utc;
    readonly updatedAt: DateTime.Utc;
    readonly settledOverride: "settled" | "active" | null;
    readonly settledAt: DateTime.Utc | null;
  },
>(threads: ReadonlyArray<T>): T | null {
  if (threads.length === 0) return null;
  return (
    threads.toSorted((left, right) => {
      const leftSettled = isThreadSettled(left) ? 1 : 0;
      const rightSettled = isThreadSettled(right) ? 1 : 0;
      if (leftSettled !== rightSettled) return leftSettled - rightSettled;
      const leftMcp = left.id.startsWith("thread:mcp:") ? 1 : 0;
      const rightMcp = right.id.startsWith("thread:mcp:") ? 1 : 0;
      if (leftMcp !== rightMcp) return leftMcp - rightMcp;
      const updatedDiff =
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt);
      if (updatedDiff !== 0) return updatedDiff;
      const createdDiff =
        DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt);
      if (createdDiff !== 0) return createdDiff;
      return left.id.localeCompare(right.id);
    })[0] ?? null
  );
}

export function makeMasterThreadReconciler(deps: {
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly masterAssistant: MasterAssistantService.MasterAssistantService["Service"] | undefined;
  readonly resolveMasterProjectId: () => Effect.Effect<ProjectId | null>;
}) {
  const { projections, masterAssistant, resolveMasterProjectId } = deps;

  const isListedMasterThread = Effect.fn("MasterAssistantRuntime.isListedMasterThread")(function* (
    masterProjectId: ProjectId,
    threadId: ThreadId,
  ) {
    const row = Option.getOrNull(yield* projections.getThread(threadId).pipe(Effect.option));
    return (
      row !== null &&
      row.projectId === masterProjectId &&
      row.deletedAt === null &&
      row.archivedAt === null &&
      isListedThreadLineage(row.lineage)
    );
  });

  const findFallbackMasterThread = Effect.fn("MasterAssistantRuntime.findFallbackMasterThread")(
    function* (masterProjectId: ProjectId) {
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
      return selectFallbackMasterThreadRow(rows);
    },
  );

  const resolveFeedbackMasterThread = Effect.fn(
    "MasterAssistantRuntime.resolveFeedbackMasterThread",
  )(function* (masterProjectId: ProjectId, preferredMasterThreadId?: ThreadId | null) {
    if (preferredMasterThreadId != null) {
      const preferred = Option.getOrNull(
        yield* projections.getThread(preferredMasterThreadId).pipe(Effect.option),
      );
      if (
        preferred !== null &&
        preferred.projectId === masterProjectId &&
        preferred.deletedAt === null &&
        preferred.archivedAt === null &&
        isListedThreadLineage(preferred.lineage)
      ) {
        return preferred;
      }
    }
    return yield* findFallbackMasterThread(masterProjectId);
  });

  const reconcile: Effect.Effect<void> = Effect.gen(function* () {
    const masterProjectId = yield* resolveMasterProjectId();
    if (masterProjectId === null) return;
    if (masterAssistant !== undefined) {
      yield* masterAssistant.ensureMasterProject.pipe(Effect.ignore);
    }
  }).pipe(Effect.withSpan("MasterAssistantRuntime.reconcile"));

  return {
    isListedMasterThread,
    findFallbackMasterThread,
    resolveFeedbackMasterThread,
    reconcile,
  };
}
