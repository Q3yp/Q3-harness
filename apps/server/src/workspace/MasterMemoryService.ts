import type {
  MasterChangeFileDiff,
  MasterChangeHistoryEntry,
  MasterChangeHistoryKind,
  ModelSelection,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  makeMasterMemoryDream,
  shouldTriggerAutoDream,
  type MasterDreamLock,
  type MasterDreamState,
} from "./masterMemoryDream.ts";
import {
  buildDreamFileDiff,
  buildMasterChangeFiles,
  CHANGE_HISTORY_FILE_PATCH_MAX_BYTES,
  CHANGE_HISTORY_MAX_ENTRIES,
  CHANGE_HISTORY_MAX_TOTAL_BYTES,
  countUnifiedPatchLines,
  extractCompletedTurnFileChanges,
  makeMasterMemoryHistory,
} from "./masterMemoryHistory.ts";
import {
  makeMasterMemoryRecall,
  parseMemoryFrontmatter,
  truncateMemoryIndex,
  validateSelectedMemoryPaths,
  type MasterMemoryRecallResult,
  type MasterMemoryType,
  type MemoryFileHeader,
  type MemoryIndexResult,
} from "./masterMemoryRecall.ts";
import { normalizeWorkspacePathKey } from "./workspacePathUtils.ts";

export {
  buildDreamFileDiff,
  buildMasterChangeFiles,
  CHANGE_HISTORY_FILE_PATCH_MAX_BYTES,
  CHANGE_HISTORY_MAX_ENTRIES,
  CHANGE_HISTORY_MAX_TOTAL_BYTES,
  countUnifiedPatchLines,
  extractCompletedTurnFileChanges,
  parseMemoryFrontmatter,
  shouldTriggerAutoDream,
  truncateMemoryIndex,
  validateSelectedMemoryPaths,
  type MasterDreamLock,
  type MasterDreamState,
  type MasterMemoryRecallResult,
  type MasterMemoryType,
  type MemoryFileHeader,
  type MemoryIndexResult,
};

export class MasterMemoryService extends Context.Service<
  MasterMemoryService,
  {
    readonly readMemoryContext: (masterRoot: string) => Effect.Effect<{
      readonly memoryIndex: string;
      readonly headers: ReadonlyArray<MemoryFileHeader>;
      readonly memoryManifest: string;
    }>;
    readonly recallForTurn: (input: {
      readonly threadId: ThreadId;
      readonly masterRoot: string;
      readonly query: string;
      readonly modelSelection: ModelSelection;
      readonly headers?: ReadonlyArray<MemoryFileHeader>;
    }) => Effect.Effect<MasterMemoryRecallResult>;
    readonly clearSurfaced: (threadId: ThreadId) => Effect.Effect<void>;
    readonly readDreamState: (masterRoot: string) => Effect.Effect<MasterDreamState>;
    readonly recordDreamSignal: (
      masterRoot: string,
      completedThreadId?: string,
    ) => Effect.Effect<MasterDreamState>;
    readonly tryAcquireDreamLock: (
      masterRoot: string,
      ownerThreadId?: ThreadId,
    ) => Effect.Effect<boolean>;
    readonly beginDreamPass: (
      masterRoot: string,
      ownerThreadId?: ThreadId,
    ) => Effect.Effect<{
      readonly lastDreamAt: string | null;
      readonly lastDreamDiff: string | null;
    }>;
    readonly completeDreamPass: (
      masterRoot: string,
      meta?: {
        readonly threadId?: ThreadId | undefined;
        readonly runId?: RunId | undefined;
        readonly summary?: string | undefined;
      },
    ) => Effect.Effect<void>;
    readonly releaseDreamLock: (
      masterRoot: string,
      ownerThreadId?: ThreadId,
    ) => Effect.Effect<void>;
    readonly beginTurnSnapshot: (masterRoot: string, runId: RunId) => Effect.Effect<void>;
    readonly completeTurnSnapshot: (
      masterRoot: string,
      input: {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly commit: boolean;
        readonly turnFileChanges?: ReadonlyArray<MasterChangeFileDiff>;
      },
    ) => Effect.Effect<{ readonly hadSnapshot: boolean; readonly recorded: boolean }>;
    readonly recordManagedFileChange: (input: {
      readonly masterRoot: string;
      readonly kind: MasterChangeHistoryKind;
      readonly relativePath: string;
      readonly before: string | null;
      readonly after: string | null;
      readonly threadId?: ThreadId | undefined;
      readonly runId?: RunId | undefined;
      readonly summary?: string | undefined;
    }) => Effect.Effect<void>;
    readonly recordChangeFiles: (input: {
      readonly masterRoot: string;
      readonly kind: MasterChangeHistoryKind;
      readonly files: ReadonlyArray<MasterChangeFileDiff>;
      readonly threadId?: ThreadId | undefined;
      readonly runId?: RunId | undefined;
      readonly summary?: string | undefined;
    }) => Effect.Effect<void>;
    readonly listChangeHistory: (
      masterRoot: string,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<MasterChangeHistoryEntry>>;
  }
>()("t3/workspace/MasterMemoryService") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const textGeneration = Option.getOrUndefined(
    yield* Effect.serviceOption(TextGeneration.TextGeneration),
  );
  // Serializes .dream-state.json and .change-history.jsonl read-modify-write operations per masterRoot.
  const dreamStateLocks = yield* KeyedLock.make<string>();
  const withMasterRootLock = <A, E, R>(masterRoot: string, effect: Effect.Effect<A, E, R>) =>
    dreamStateLocks.withLock(normalizeWorkspacePathKey(masterRoot, path), effect);

  const recall = makeMasterMemoryRecall({ fileSystem, path, textGeneration });
  const history = makeMasterMemoryHistory({ fileSystem, path, withMasterRootLock });
  const dream = makeMasterMemoryDream({
    fileSystem,
    path,
    withMasterRootLock,
    appendChangeHistoryUnlocked: history.appendChangeHistoryUnlocked,
    advanceInFlightSnapshotsUnlocked: history.advanceInFlightSnapshotsUnlocked,
  });

  return MasterMemoryService.of({
    readMemoryContext: recall.readMemoryContext,
    recallForTurn: recall.recallForTurn,
    clearSurfaced: recall.clearSurfaced,
    readDreamState: dream.readDreamState,
    recordDreamSignal: dream.recordDreamSignal,
    tryAcquireDreamLock: dream.tryAcquireDreamLock,
    beginDreamPass: dream.beginDreamPass,
    completeDreamPass: dream.completeDreamPass,
    releaseDreamLock: dream.releaseDreamLock,
    beginTurnSnapshot: history.beginTurnSnapshot,
    completeTurnSnapshot: history.completeTurnSnapshot,
    recordManagedFileChange: history.recordManagedFileChange,
    recordChangeFiles: history.recordChangeFiles,
    listChangeHistory: history.listChangeHistory,
  });
});

export const layer = Layer.effect(MasterMemoryService, make);
