import {
  IsoDateTime,
  TrimmedNonEmptyString,
  type MasterChangeHistoryEntry,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  buildDreamFileDiff,
  buildMasterChangeFiles,
  snapshotMasterTrackedFiles,
} from "./masterMemoryHistory.ts";
import { resolveSafeMasterInternalPath } from "./masterSafeFs.ts";
import { normalizeWorkspacePathKey } from "./workspacePathUtils.ts";

const DREAM_MIN_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const DREAM_MIN_EVENTS = 5;
const DREAM_LOCK_STALE_MS = 60 * 60 * 1_000;

export interface MasterDreamLock {
  readonly pid: number;
  readonly startedAt: string;
  readonly claimedThreadIds: ReadonlyArray<string>;
  readonly ownerThreadId?: string | undefined;
}

export interface MasterDreamState {
  readonly lastDreamAt: string | null;
  readonly eventsSinceDream: number;
  readonly completedThreadIds: ReadonlyArray<string>;
  readonly lock: MasterDreamLock | null;
  readonly lastDreamDiff: string | null;
}

const DEFAULT_DREAM_STATE: MasterDreamState = {
  lastDreamAt: null,
  eventsSinceDream: 0,
  completedThreadIds: [],
  lock: null,
  lastDreamDiff: null,
};

const MasterDreamLockJsonSchema = Schema.Struct({
  pid: Schema.Finite,
  startedAt: Schema.String,
  claimedThreadIds: Schema.optional(Schema.Array(Schema.String)),
  ownerThreadId: Schema.optional(Schema.String),
});

const MasterDreamStateJsonSchema = Schema.Struct({
  lastDreamAt: Schema.optional(Schema.NullOr(Schema.String)),
  eventsSinceDream: Schema.optional(Schema.Finite),
  completedThreadIds: Schema.optional(Schema.Array(Schema.String)),
  lock: Schema.optional(Schema.NullOr(MasterDreamLockJsonSchema)),
  lastDreamDiff: Schema.optional(Schema.NullOr(Schema.String)),
});

const decodeDreamStateJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(MasterDreamStateJsonSchema),
);
const encodeDreamStateJson = Schema.encodeEffect(fromJsonStringPretty(MasterDreamStateJsonSchema));

function dedupeTrimmedStrings(raw: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  if (raw === undefined) return [];
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const value of raw) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseDreamState(raw: string): MasterDreamState {
  const decoded = decodeDreamStateJson(raw);
  if (Option.isNone(decoded)) return DEFAULT_DREAM_STATE;
  const parsed = decoded.value;
  const completedThreadIds = dedupeTrimmedStrings(parsed.completedThreadIds);
  const parsedEvents = Math.max(0, Math.floor(parsed.eventsSinceDream ?? 0));
  const lock: MasterDreamLock | null =
    parsed.lock !== null && parsed.lock !== undefined
      ? {
          pid: parsed.lock.pid,
          startedAt: parsed.lock.startedAt,
          claimedThreadIds: dedupeTrimmedStrings(parsed.lock.claimedThreadIds),
          ...(parsed.lock.ownerThreadId !== undefined
            ? { ownerThreadId: parsed.lock.ownerThreadId }
            : {}),
        }
      : null;
  const lastDreamDiff =
    parsed.lastDreamDiff !== null &&
    parsed.lastDreamDiff !== undefined &&
    parsed.lastDreamDiff.trim().length > 0
      ? parsed.lastDreamDiff
      : null;
  return {
    lastDreamAt: parsed.lastDreamAt ?? null,
    eventsSinceDream: Math.max(parsedEvents, completedThreadIds.length),
    completedThreadIds,
    lock,
    lastDreamDiff,
  };
}

/** Three-gate AutoDream check: >= 5 closed dispatched tasks, >= 24h elapsed, and no active lock. */
export function shouldTriggerAutoDream(state: MasterDreamState, nowMs: number): boolean {
  if (state.eventsSinceDream < DREAM_MIN_EVENTS) return false;
  if (state.lastDreamAt !== null) {
    const lastMs = Date.parse(state.lastDreamAt);
    if (Number.isFinite(lastMs) && nowMs - lastMs < DREAM_MIN_INTERVAL_MS) {
      return false;
    }
  }
  if (state.lock !== null) {
    const lockMs = Date.parse(state.lock.startedAt);
    if (Number.isFinite(lockMs) && nowMs - lockMs < DREAM_LOCK_STALE_MS) {
      return false;
    }
  }
  return true;
}

export function makeMasterMemoryDream(deps: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly withMasterRootLock: <A, E, R>(
    masterRoot: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly appendChangeHistoryUnlocked: (
    masterRoot: string,
    entry: MasterChangeHistoryEntry,
  ) => Effect.Effect<void>;
  readonly advanceInFlightSnapshotsUnlocked?: (
    masterRoot: string,
    excludeRunKey: string | null,
    updates: ReadonlyArray<readonly [string, string | null]>,
  ) => void;
}) {
  const {
    fileSystem,
    path,
    withMasterRootLock,
    appendChangeHistoryUnlocked,
    advanceInFlightSnapshotsUnlocked,
  } = deps;
  // Pre-dream file snapshots keyed by normalized masterRoot for computing previous-dream diffs.
  const activeDreamSnapshots = new Map<string, ReadonlyMap<string, string>>();

  const readDreamStateUnlocked = Effect.fn("MasterMemoryService.readDreamStateUnlocked")(function* (
    masterRoot: string,
  ) {
    const safePathOpt = yield* resolveSafeMasterInternalPath(
      masterRoot,
      ["memory", ".dream-state.json"],
      path,
    ).pipe(
      Effect.asSome,
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    if (Option.isNone(safePathOpt)) return DEFAULT_DREAM_STATE;
    const raw = yield* fileSystem
      .readFileString(safePathOpt.value)
      .pipe(Effect.orElseSucceed(() => ""));
    return raw.trim().length === 0 ? DEFAULT_DREAM_STATE : parseDreamState(raw);
  });

  const writeDreamStateUnlocked = Effect.fn("MasterMemoryService.writeDreamStateUnlocked")(
    function* (masterRoot: string, state: MasterDreamState) {
      const safePathOpt = yield* resolveSafeMasterInternalPath(
        masterRoot,
        ["memory", ".dream-state.json"],
        path,
      ).pipe(
        Effect.asSome,
        Effect.catch((cause) =>
          Effect.logWarning("Refusing to write Master AutoDream state to unsafe path", {
            masterRoot,
            cause,
          }).pipe(Effect.as(Option.none<string>())),
        ),
      );
      if (Option.isNone(safePathOpt)) return false;
      const serialized = yield* encodeDreamStateJson(state).pipe(
        Effect.map((json) => `${json}\n`),
        Effect.catch((cause) =>
          Effect.logWarning("Failed to serialize Master AutoDream state", {
            masterRoot,
            cause,
          }).pipe(Effect.as(null as string | null)),
        ),
      );
      if (serialized === null) return false;
      return yield* writeFileStringAtomically({
        filePath: safePathOpt.value,
        contents: serialized,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("Failed to persist Master AutoDream state", {
            masterRoot,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
    },
  );

  const readDreamState = Effect.fn("MasterMemoryService.readDreamState")(function* (
    masterRoot: string,
  ) {
    return yield* withMasterRootLock(masterRoot, readDreamStateUnlocked(masterRoot));
  });

  const recordDreamSignal = Effect.fn("MasterMemoryService.recordDreamSignal")(function* (
    masterRoot: string,
    completedThreadId?: string,
  ) {
    return yield* withMasterRootLock(
      masterRoot,
      Effect.gen(function* () {
        const current = yield* readDreamStateUnlocked(masterRoot);
        if (
          completedThreadId !== undefined &&
          current.completedThreadIds.includes(completedThreadId)
        ) {
          return current;
        }
        const nextCompletedIds =
          completedThreadId === undefined
            ? current.completedThreadIds
            : [...current.completedThreadIds, completedThreadId];
        const next: MasterDreamState = {
          ...current,
          eventsSinceDream: current.eventsSinceDream + 1,
          completedThreadIds: nextCompletedIds,
        };
        const persisted = yield* writeDreamStateUnlocked(masterRoot, next);
        return persisted ? next : current;
      }),
    );
  });

  const lockHeldByOther = (
    lock: MasterDreamLock | null,
    ownerThreadId: ThreadId | undefined,
    nowMs: number,
  ): boolean => {
    if (lock === null || ownerThreadId === undefined || lock.ownerThreadId === undefined) {
      return false;
    }
    if (lock.ownerThreadId === ownerThreadId) return false;
    const lockMs = Date.parse(lock.startedAt);
    return Number.isFinite(lockMs) && nowMs - lockMs < DREAM_LOCK_STALE_MS;
  };

  const tryAcquireDreamLock = Effect.fn("MasterMemoryService.tryAcquireDreamLock")(function* (
    masterRoot: string,
    ownerThreadId?: ThreadId,
  ) {
    return yield* withMasterRootLock(
      masterRoot,
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const current = yield* readDreamStateUnlocked(masterRoot);
        if (!shouldTriggerAutoDream(current, nowMs)) return false;
        const next: MasterDreamState = {
          ...current,
          lock: {
            pid: process.pid,
            startedAt: DateTime.formatIso(now),
            claimedThreadIds: [...current.completedThreadIds],
            ...(ownerThreadId !== undefined ? { ownerThreadId } : {}),
          },
        };
        return yield* writeDreamStateUnlocked(masterRoot, next);
      }),
    );
  });

  const beginDreamPass = Effect.fn("MasterMemoryService.beginDreamPass")(function* (
    masterRoot: string,
    ownerThreadId?: ThreadId,
  ) {
    return yield* withMasterRootLock(
      masterRoot,
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const current = yield* readDreamStateUnlocked(masterRoot);
        if (lockHeldByOther(current.lock, ownerThreadId, nowMs)) {
          return {
            lastDreamAt: current.lastDreamAt,
            lastDreamDiff: current.lastDreamDiff,
          };
        }
        const snapshot = yield* snapshotMasterTrackedFiles({ fileSystem, path, masterRoot });
        activeDreamSnapshots.set(normalizeWorkspacePathKey(masterRoot, path), snapshot);
        const next: MasterDreamState = {
          ...current,
          lock: {
            pid: current.lock?.pid ?? process.pid,
            startedAt: current.lock?.startedAt ?? DateTime.formatIso(now),
            claimedThreadIds: [...current.completedThreadIds],
            ...(ownerThreadId !== undefined
              ? { ownerThreadId }
              : current.lock?.ownerThreadId !== undefined
                ? { ownerThreadId: current.lock.ownerThreadId }
                : {}),
          },
        };
        yield* writeDreamStateUnlocked(masterRoot, next);
        return {
          lastDreamAt: current.lastDreamAt,
          lastDreamDiff: current.lastDreamDiff,
        };
      }),
    );
  });

  const completeDreamPass = Effect.fn("MasterMemoryService.completeDreamPass")(function* (
    masterRoot: string,
    meta?: {
      readonly threadId?: ThreadId | undefined;
      readonly runId?: RunId | undefined;
      readonly summary?: string | undefined;
    },
  ) {
    yield* withMasterRootLock(
      masterRoot,
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const nowIso = DateTime.formatIso(now);
        const current = yield* readDreamStateUnlocked(masterRoot);
        if (lockHeldByOther(current.lock, meta?.threadId, nowMs)) return;
        const rootKey = normalizeWorkspacePathKey(masterRoot, path);
        const beforeSnapshot = activeDreamSnapshots.get(rootKey);
        activeDreamSnapshots.delete(rootKey);
        const afterSnapshot =
          beforeSnapshot === undefined
            ? undefined
            : yield* snapshotMasterTrackedFiles({ fileSystem, path, masterRoot });
        const lastDreamDiff =
          beforeSnapshot === undefined || afterSnapshot === undefined
            ? current.lastDreamDiff
            : buildDreamFileDiff(beforeSnapshot, afterSnapshot);
        if (beforeSnapshot !== undefined && afterSnapshot !== undefined) {
          const files = buildMasterChangeFiles(beforeSnapshot, afterSnapshot);
          if (files.length > 0) {
            yield* appendChangeHistoryUnlocked(masterRoot, {
              id: TrimmedNonEmptyString.make(
                `dream:${DateTime.toEpochMillis(now)}:${meta?.runId ?? "pass"}`,
              ),
              kind: "dream",
              createdAt: IsoDateTime.make(nowIso),
              ...(meta?.threadId !== undefined ? { threadId: meta.threadId } : {}),
              ...(meta?.runId !== undefined ? { runId: meta.runId } : {}),
              ...(meta?.summary !== undefined ? { summary: meta.summary } : {}),
              files,
            });
            advanceInFlightSnapshotsUnlocked?.(
              masterRoot,
              null,
              files.map((file) => [file.path, afterSnapshot.get(file.path) ?? null] as const),
            );
          }
        }
        const claimed = new Set(current.lock?.claimedThreadIds ?? []);
        // Consume only tasks claimed when this dream started; keep tasks completed while /dream ran.
        const remainingIds =
          claimed.size === 0
            ? []
            : current.completedThreadIds.filter((threadId) => !claimed.has(threadId));
        yield* writeDreamStateUnlocked(masterRoot, {
          lastDreamAt: nowIso,
          eventsSinceDream: remainingIds.length,
          completedThreadIds: remainingIds,
          lock: null,
          lastDreamDiff,
        });
      }),
    );
  });

  const releaseDreamLock = Effect.fn("MasterMemoryService.releaseDreamLock")(function* (
    masterRoot: string,
    ownerThreadId?: ThreadId,
  ) {
    yield* withMasterRootLock(
      masterRoot,
      Effect.gen(function* () {
        const current = yield* readDreamStateUnlocked(masterRoot);
        if (current.lock === null) return;
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (lockHeldByOther(current.lock, ownerThreadId, nowMs)) return;
        activeDreamSnapshots.delete(normalizeWorkspacePathKey(masterRoot, path));
        yield* writeDreamStateUnlocked(masterRoot, { ...current, lock: null });
      }),
    );
  });

  return {
    readDreamState,
    recordDreamSignal,
    tryAcquireDreamLock,
    beginDreamPass,
    completeDreamPass,
    releaseDreamLock,
  };
}
