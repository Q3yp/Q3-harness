import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  MasterChangeFileDiff,
  MasterChangeHistoryEntry,
  MasterChangeHistoryKind,
} from "@t3tools/contracts/master";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { truncateMasterMemory, type MasterMemoryCapResult } from "./masterAgentsAssembler.ts";
import {
  makeMasterMemoryDream,
  shouldTriggerAutoDream,
  type MasterDreamLock,
  type MasterDreamState,
} from "./masterMemoryDream.ts";
import {
  buildMasterChangeFiles,
  CHANGE_HISTORY_FILE_PATCH_MAX_BYTES,
  CHANGE_HISTORY_MAX_ENTRIES,
  CHANGE_HISTORY_MAX_TOTAL_BYTES,
  countUnifiedPatchLines,
  extractCompletedTurnFileChanges,
  makeMasterMemoryHistory,
} from "./masterMemoryHistory.ts";
import { normalizeWorkspacePathKey } from "./workspacePathUtils.ts";

export {
  buildMasterChangeFiles,
  CHANGE_HISTORY_FILE_PATCH_MAX_BYTES,
  CHANGE_HISTORY_MAX_ENTRIES,
  CHANGE_HISTORY_MAX_TOTAL_BYTES,
  countUnifiedPatchLines,
  extractCompletedTurnFileChanges,
  shouldTriggerAutoDream,
  truncateMasterMemory,
  type MasterDreamLock,
  type MasterDreamState,
  type MasterMemoryCapResult,
};

export class MasterMemoryService extends Context.Service<
  MasterMemoryService,
  {
    readonly readDreamState: (masterRoot: string) => Effect.Effect<MasterDreamState>;
    readonly recordDreamSignal: (
      masterRoot: string,
      completedThreadId?: string,
    ) => Effect.Effect<MasterDreamState>;
    readonly tryAcquireDreamLock: (
      masterRoot: string,
      ownerThreadId?: ThreadId,
    ) => Effect.Effect<boolean>;
    readonly beginDreamPass: (masterRoot: string, ownerThreadId?: ThreadId) => Effect.Effect<void>;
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
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
  }
>()("t3/workspace/MasterMemoryService") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Serializes .dream-state.json and .change-history.jsonl read-modify-write operations per masterRoot.
  const dreamStateLocks = yield* KeyedLock.make<string>();
  const changesPubSub = yield* PubSub.unbounded<void>();
  const notifyStateChanged = PubSub.publish(changesPubSub, undefined).pipe(Effect.asVoid);
  const withMasterRootLock = <A, E, R>(masterRoot: string, effect: Effect.Effect<A, E, R>) =>
    dreamStateLocks.withLock(normalizeWorkspacePathKey(masterRoot, path), effect);

  const history = makeMasterMemoryHistory({
    fileSystem,
    path,
    withMasterRootLock,
    onStateChanged: notifyStateChanged,
  });
  const dream = makeMasterMemoryDream({
    fileSystem,
    path,
    activeDreamSnapshots: history.activeDreamSnapshots,
    withMasterRootLock,
    appendChangeHistoryUnlocked: history.appendChangeHistoryUnlocked,
    advanceInFlightSnapshotsUnlocked: history.advanceInFlightSnapshotsUnlocked,
    onStateChanged: notifyStateChanged,
  });

  return MasterMemoryService.of({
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
    get subscribeChanges() {
      return PubSub.subscribe(changesPubSub).pipe(Effect.map(Stream.fromSubscription));
    },
  });
});

export const layer = Layer.effect(MasterMemoryService, make);
