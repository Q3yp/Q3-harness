import {
  IsoDateTime,
  MasterChangeHistoryEntry,
  NonNegativeInt,
  TrimmedNonEmptyString,
  type MasterChangeFileDiff,
  type MasterChangeHistoryKind,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  isMasterManagedRelativePath,
  resolveMasterRelativePath,
} from "@t3tools/shared/masterPaths";
import { truncateUtf8Bytes, utf8ByteLength } from "@t3tools/shared/utf8";
import { createTwoFilesPatch } from "diff";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { MEMORY_SCAN_MAX_FILES } from "./masterMemoryRecall.ts";
import {
  readSafeMasterRootFile,
  realpathOrNull,
  resolveSafeMasterInternalPath,
  scanSafeMasterMarkdownFiles,
} from "./masterSafeFs.ts";
import { normalizeWorkspacePathKey, readBoundedUtf8File } from "./workspacePathUtils.ts";

export const CHANGE_HISTORY_MAX_ENTRIES = 100;
export const CHANGE_HISTORY_FILE_PATCH_MAX_BYTES = 32 * 1024;
export const CHANGE_HISTORY_MAX_TOTAL_BYTES = 512 * 1024;
const ACTIVE_TURN_SNAPSHOTS_MAX = 32;
const DREAM_DIFF_MAX_CHARS = 6_000;
const DREAM_SNAPSHOT_FILE_MAX_BYTES = 64 * 1024;
const DREAM_ROOT_FILES = ["MEMORY.md", "USER.md", "SOUL.md", "AGENT.md"] as const;
const DREAM_TRACKED_DIRS = ["memory", "workflows", "subagents"] as const;

/**
 * Deduplicates legacy change-history records that share the same `(kind, runId)`,
 * merging per-file diffs by path (newer record wins per path) while keeping chronological order.
 */
export function dedupeChangeHistoryEntries(
  entries: ReadonlyArray<MasterChangeHistoryEntry>,
): ReadonlyArray<MasterChangeHistoryEntry> {
  const deduped: Array<MasterChangeHistoryEntry> = [];
  const indexByRunKey = new Map<string, number>();

  for (const entry of entries) {
    if (entry.runId === undefined) {
      deduped.push(entry);
      continue;
    }
    const key = `${entry.kind}\0${entry.runId}`;
    const existingIndex = indexByRunKey.get(key);
    if (existingIndex === undefined) {
      indexByRunKey.set(key, deduped.length);
      deduped.push(entry);
      continue;
    }
    const existing = deduped[existingIndex]!;
    const mergedFilesByPath = new Map<string, MasterChangeFileDiff>();
    for (const file of existing.files) {
      mergedFilesByPath.set(file.path.toLowerCase(), file);
    }
    for (const file of entry.files) {
      mergedFilesByPath.set(file.path.toLowerCase(), file);
    }
    deduped[existingIndex] = {
      ...existing,
      ...entry,
      ...((entry.threadId ?? existing.threadId)
        ? { threadId: entry.threadId ?? existing.threadId }
        : {}),
      ...((entry.summary ?? existing.summary)
        ? { summary: entry.summary ?? existing.summary }
        : {}),
      files: Array.from(mergedFilesByPath.values()),
    };
  }
  return deduped;
}

const decodeChangeHistoryLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(MasterChangeHistoryEntry),
);

export function countUnifiedPatchLines(patch: string): {
  readonly additions: number;
  readonly deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

function capFilePatch(
  patch: string,
  maxBytes: number = CHANGE_HISTORY_FILE_PATCH_MAX_BYTES,
): string {
  return truncateUtf8Bytes(patch, maxBytes);
}

function sanitizeChangeHistoryEntry(
  entry: MasterChangeHistoryEntry,
  maxPatchBytes: number = CHANGE_HISTORY_FILE_PATCH_MAX_BYTES,
): MasterChangeHistoryEntry {
  return {
    ...entry,
    files: entry.files.map((file) => ({
      ...file,
      patch: capFilePatch(file.patch, maxPatchBytes),
    })),
  };
}

function enforceChangeHistoryBudget(
  entries: ReadonlyArray<MasterChangeHistoryEntry>,
  maxEntries: number = CHANGE_HISTORY_MAX_ENTRIES,
  maxTotalBytes: number = CHANGE_HISTORY_MAX_TOTAL_BYTES,
): ReadonlyArray<MasterChangeHistoryEntry> {
  const bounded = entries.slice(-maxEntries).map((entry) => sanitizeChangeHistoryEntry(entry));
  if (bounded.length === 0) return bounded;

  const serializedBytes = (items: ReadonlyArray<MasterChangeHistoryEntry>) =>
    utf8ByteLength(`${items.map((item) => JSON.stringify(item)).join("\n")}\n`);

  while (bounded.length > 1 && serializedBytes(bounded) > maxTotalBytes) {
    bounded.shift();
  }

  // If the single newest entry still exceeds total budget (e.g. many large files), shrink its patches proportionally.
  const latest = bounded[0];
  if (latest !== undefined && serializedBytes(bounded) > maxTotalBytes) {
    const fileCount = Math.max(1, latest.files.length);
    const perFileBudget = Math.max(256, Math.floor((maxTotalBytes - 4_096) / fileCount));
    bounded[0] = sanitizeChangeHistoryEntry(latest, perFileBudget);
  }
  return bounded;
}

function extractPatchSectionPath(section: string): string | null {
  const lines = section.replace(/\r\n/g, "\n").split("\n");
  let fromMinus: string | null = null;
  for (const line of lines) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).split("\t")[0]?.trim() ?? "";
      if (target && target !== "/dev/null") return target;
    } else if (line.startsWith("--- ")) {
      const source = line.slice(4).split("\t")[0]?.trim() ?? "";
      if (source && source !== "/dev/null") fromMinus = source;
    } else if (line.startsWith("diff --git ")) {
      const match = /^diff --git\s+(?:"a\/([^"]+)"|a\/(\S+))\s+(?:"b\/([^"]+)"|b\/(\S+))/.exec(
        line,
      );
      const bPath = match?.[3] ?? match?.[4];
      if (bPath) fromMinus = fromMinus ?? bPath;
    }
  }
  return fromMinus;
}

function splitUnifiedDiffSections(patch: string): ReadonlyArray<string> {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  const sections: Array<Array<string>> = [];
  let current: Array<string> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const startsNewGitDiff = line.startsWith("diff --git ");
    const startsNewHeader =
      line.startsWith("--- ") &&
      lines[i + 1]?.startsWith("+++ ") === true &&
      current.some((existing) => existing.startsWith("@@") || existing.startsWith("+++ "));
    if ((startsNewGitDiff || startsNewHeader) && current.length > 0) {
      sections.push(current);
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) sections.push(current);
  return sections.map((sec) => sec.join("\n").trim()).filter((sec) => sec.length > 0);
}

/**
 * Fallback extractor for completed Master turn file_change items when an in-memory pre-turn
 * snapshot is unavailable (for example after a mid-turn server restart).
 * Ignores failed/cancelled items and splits multi-file patches by their actual per-file headers.
 */
export function extractCompletedTurnFileChanges(
  masterRoot: string,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<MasterChangeFileDiff> {
  const patchesByPath = new Map<
    string,
    { readonly path: string; readonly patches: Array<string> }
  >();
  for (const item of turnItems) {
    if (item.type !== "file_change") continue;
    if (item.status === "failed" || item.status === "cancelled") continue;
    const rawPatch = item.diffStr?.trim() ?? "";
    if (rawPatch.length === 0) continue;

    const sections = splitUnifiedDiffSections(rawPatch);
    for (const section of sections) {
      const sectionPath = extractPatchSectionPath(section) ?? item.fileName;
      const relativePath = resolveMasterRelativePath(sectionPath, masterRoot, {
        stripGitPrefix: true,
      });
      if (relativePath === null || !isMasterManagedRelativePath(relativePath)) continue;
      const key = relativePath.toLowerCase();
      const existing = patchesByPath.get(key);
      if (existing !== undefined) {
        existing.patches.push(section);
      } else {
        patchesByPath.set(key, { path: relativePath, patches: [section] });
      }
    }
  }

  const out: Array<MasterChangeFileDiff> = [];
  for (const { path: relativePath, patches } of patchesByPath.values()) {
    const combined = capFilePatch(patches.join("\n"));
    const counts = countUnifiedPatchLines(combined);
    out.push({
      path: TrimmedNonEmptyString.make(relativePath),
      status: combined.includes("--- /dev/null")
        ? "added"
        : combined.includes("+++ /dev/null")
          ? "deleted"
          : "modified",
      additions: NonNegativeInt.make(counts.additions),
      deletions: NonNegativeInt.make(counts.deletions),
      patch: combined,
    });
  }
  return out;
}

interface SnapshotDiffItem {
  readonly relativePath: string;
  readonly status: "added" | "modified" | "deleted";
  readonly patch: string;
}

function stripDiffPreamble(patch: string): string {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => line.startsWith("--- "));
  return (start >= 0 ? lines.slice(start) : lines).join("\n").trimEnd();
}

function diffSnapshots(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  options: { readonly context: number; readonly compactDelete?: boolean },
): ReadonlyArray<SnapshotDiffItem> {
  const allPaths = Array.from(new Set([...before.keys(), ...after.keys()])).toSorted();
  const items: Array<SnapshotDiffItem> = [];
  for (const relativePath of allPaths) {
    const prev = before.get(relativePath);
    const next = after.get(relativePath);
    if (prev === next) continue;
    if (prev === undefined && next !== undefined) {
      const patch = stripDiffPreamble(
        createTwoFilesPatch("/dev/null", relativePath, "", next, "", "", {
          context: options.context,
        }),
      );
      items.push({ relativePath, status: "added", patch });
    } else if (prev !== undefined && next === undefined) {
      const patch = options.compactDelete
        ? `--- ${relativePath}\n+++ /dev/null (deleted)`
        : stripDiffPreamble(
            createTwoFilesPatch(relativePath, "/dev/null", prev, "", "", "", {
              context: options.context,
            }),
          );
      items.push({ relativePath, status: "deleted", patch });
    } else if (prev !== undefined && next !== undefined) {
      const patch = stripDiffPreamble(
        createTwoFilesPatch(relativePath, relativePath, prev, next, "", "", {
          context: options.context,
        }),
      );
      items.push({ relativePath, status: "modified", patch });
    }
  }
  return items;
}

/** Builds structured per-file unified diffs between two Master file snapshots (without 6KB truncation). */
export function buildMasterChangeFiles(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): ReadonlyArray<MasterChangeFileDiff> {
  return diffSnapshots(before, after, { context: 3 }).map(({ relativePath, status, patch }) => {
    const capped = capFilePatch(patch);
    const counts = countUnifiedPatchLines(capped);
    return {
      path: TrimmedNonEmptyString.make(relativePath),
      status,
      additions: NonNegativeInt.make(counts.additions),
      deletions: NonNegativeInt.make(counts.deletions),
      patch: capped,
    };
  });
}

/**
 * Computes a compact unified diff of Master's mutable memory/workflow/subagent markdown files between
 * two snapshots so a subsequent (or queued) `/dream` pass sees what the previous pass changed.
 */
export function buildDreamFileDiff(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  maxChars: number = DREAM_DIFF_MAX_CHARS,
): string | null {
  const sections = diffSnapshots(before, after, { context: 1, compactDelete: true }).map(
    (entry) => entry.patch,
  );
  if (sections.length === 0) return null;
  const combined = sections.join("\n\n").trim();
  if (combined.length <= maxChars) return combined;
  return `${combined.slice(0, maxChars)}\n... [truncated]`;
}

export const snapshotMasterTrackedFiles = Effect.fn("MasterMemoryService.snapshotTrackedFiles")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly masterRoot: string;
  }): Effect.fn.Return<ReadonlyMap<string, string>> {
    const { fileSystem, path, masterRoot } = input;
    const snapshot = new Map<string, string>();
    const realMasterRoot = yield* realpathOrNull(masterRoot, path);
    if (realMasterRoot === null) return snapshot;
    const realRootKey = normalizeWorkspacePathKey(realMasterRoot, path);

    for (const rootFile of DREAM_ROOT_FILES) {
      const content = yield* readSafeMasterRootFile({
        fileSystem,
        path,
        realMasterRoot,
        realRootKey,
        fileName: rootFile,
        maxBytes: DREAM_SNAPSHOT_FILE_MAX_BYTES,
      });
      if (content !== null) {
        snapshot.set(rootFile, content);
      }
    }
    for (const dirName of DREAM_TRACKED_DIRS) {
      const files = yield* scanSafeMasterMarkdownFiles({
        fileSystem,
        path,
        masterRoot,
        subDir: dirName,
        recursive: true,
        maxFiles: MEMORY_SCAN_MAX_FILES,
      });
      for (const file of files) {
        const content = yield* readBoundedUtf8File(
          fileSystem,
          file.fullPath,
          DREAM_SNAPSHOT_FILE_MAX_BYTES,
        );
        snapshot.set(file.relativePath, content);
      }
    }
    return snapshot;
  },
);

const isNotFoundCause = (cause: unknown): boolean => {
  if (cause === null || typeof cause !== "object") return false;
  if ("reason" in cause) {
    const reason = (cause as { readonly reason?: { readonly _tag?: string } }).reason;
    if (reason?._tag === "NotFound") return true;
  }
  if ("code" in cause && (cause as NodeJS.ErrnoException).code === "ENOENT") return true;
  return false;
};

export function makeMasterMemoryHistory(deps: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly withMasterRootLock: <A, E, R>(
    masterRoot: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}) {
  const { fileSystem, path, withMasterRootLock } = deps;
  // Pre-turn file snapshots keyed by `${rootKey}\0${runId}` for ordinary Master turns.
  const activeTurnSnapshots = new Map<string, Map<string, string>>();
  // Runs already finalized in this process so duplicate terminal `run.updated` events do not re-trigger fallback logging.
  const finalizedTurnRuns = new Set<string>();

  const turnSnapshotKey = (masterRoot: string, runId: RunId): string =>
    `${normalizeWorkspacePathKey(masterRoot, path)}\0${runId}`;

  /** Advances other in-flight Master turn snapshots so committed edits are not double-attributed. */
  const advanceInFlightSnapshotsUnlocked = (
    masterRoot: string,
    excludeRunKey: string | null,
    updates: ReadonlyArray<readonly [string, string | null]>,
  ): void => {
    if (updates.length === 0) return;
    const prefix = `${normalizeWorkspacePathKey(masterRoot, path)}\0`;
    for (const [key, snapshot] of activeTurnSnapshots) {
      if (key === excludeRunKey || !key.startsWith(prefix)) continue;
      for (const [relativePath, nextContent] of updates) {
        if (nextContent === null) {
          snapshot.delete(relativePath);
        } else {
          snapshot.set(relativePath, nextContent);
        }
      }
    }
  };

  const readChangeHistoryUnlocked = Effect.fn("MasterMemoryService.readChangeHistoryUnlocked")(
    function* (masterRoot: string) {
      const safePath = yield* resolveSafeMasterInternalPath(
        masterRoot,
        ["memory", ".change-history.jsonl"],
        path,
      );
      const raw = yield* fileSystem
        .readFileString(safePath)
        .pipe(Effect.catchIf(isNotFoundCause, () => Effect.succeed("")));
      if (raw.trim().length === 0) return [] as ReadonlyArray<MasterChangeHistoryEntry>;
      const entries: Array<MasterChangeHistoryEntry> = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const decoded = decodeChangeHistoryLine(trimmed);
        if (Option.isSome(decoded) && decoded.value.files.length > 0) {
          entries.push(decoded.value);
        }
      }
      return dedupeChangeHistoryEntries(entries);
    },
  );

  const appendChangeHistoryUnlocked = Effect.fn("MasterMemoryService.appendChangeHistoryUnlocked")(
    function* (masterRoot: string, entry: MasterChangeHistoryEntry) {
      if (entry.files.length === 0) return;
      const safePathOpt = yield* resolveSafeMasterInternalPath(
        masterRoot,
        ["memory", ".change-history.jsonl"],
        path,
      ).pipe(
        Effect.asSome,
        Effect.catch((cause) =>
          Effect.logWarning("Refusing to write Master change history to unsafe path", {
            masterRoot,
            cause,
          }).pipe(Effect.as(Option.none<string>())),
        ),
      );
      if (Option.isNone(safePathOpt)) return;
      const existingOpt = yield* readChangeHistoryUnlocked(masterRoot).pipe(
        Effect.asSome,
        Effect.catch((cause) =>
          Effect.logWarning("Skipping Master change history append after read failure", {
            masterRoot,
            cause,
          }).pipe(Effect.as(Option.none<ReadonlyArray<MasterChangeHistoryEntry>>())),
        ),
      );
      if (Option.isNone(existingOpt)) return;
      if (
        (entry.kind === "turn" || entry.kind === "dream") &&
        entry.runId !== undefined &&
        existingOpt.value.some(
          (existing) => existing.kind === entry.kind && existing.runId === entry.runId,
        )
      ) {
        return;
      }
      const next = enforceChangeHistoryBudget([...existingOpt.value, entry]);
      const contents = `${next.map((item) => JSON.stringify(item)).join("\n")}\n`;
      yield* writeFileStringAtomically({
        filePath: safePathOpt.value,
        contents,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.catch((cause) =>
          Effect.logWarning("Failed to persist Master change history", {
            masterRoot,
            cause,
          }),
        ),
      );
    },
  );

  const recordChangeFiles = Effect.fn("MasterMemoryService.recordChangeFiles")(function* (input: {
    readonly masterRoot: string;
    readonly kind: MasterChangeHistoryKind;
    readonly files: ReadonlyArray<MasterChangeFileDiff>;
    readonly threadId?: ThreadId | undefined;
    readonly runId?: RunId | undefined;
    readonly summary?: string | undefined;
  }) {
    if (input.files.length === 0) return;
    yield* withMasterRootLock(
      input.masterRoot,
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        yield* appendChangeHistoryUnlocked(input.masterRoot, {
          id: TrimmedNonEmptyString.make(
            `${input.kind}:${DateTime.toEpochMillis(now)}:${input.runId ?? input.files[0]!.path}`,
          ),
          kind: input.kind,
          createdAt: IsoDateTime.make(nowIso),
          ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          files: input.files,
        });
      }),
    );
  });

  const recordManagedFileChange = Effect.fn("MasterMemoryService.recordManagedFileChange")(
    function* (input: {
      readonly masterRoot: string;
      readonly kind: MasterChangeHistoryKind;
      readonly relativePath: string;
      readonly before: string | null;
      readonly after: string | null;
      readonly threadId?: ThreadId | undefined;
      readonly runId?: RunId | undefined;
      readonly summary?: string | undefined;
    }) {
      const normalizedPath = resolveMasterRelativePath(input.relativePath);
      if (normalizedPath === null || !isMasterManagedRelativePath(normalizedPath)) return;
      const before = new Map<string, string>();
      const after = new Map<string, string>();
      if (input.before !== null) before.set(normalizedPath, input.before);
      if (input.after !== null) after.set(normalizedPath, input.after);
      const files = buildMasterChangeFiles(before, after);
      if (files.length === 0) return;
      yield* withMasterRootLock(
        input.masterRoot,
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          yield* appendChangeHistoryUnlocked(input.masterRoot, {
            id: TrimmedNonEmptyString.make(
              `${input.kind}:${DateTime.toEpochMillis(now)}:${input.runId ?? files[0]!.path}`,
            ),
            kind: input.kind,
            createdAt: IsoDateTime.make(nowIso),
            ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
            ...(input.runId !== undefined ? { runId: input.runId } : {}),
            ...(input.summary !== undefined ? { summary: input.summary } : {}),
            files,
          });
          advanceInFlightSnapshotsUnlocked(input.masterRoot, null, [[normalizedPath, input.after]]);
        }),
      );
    },
  );

  const listChangeHistory = Effect.fn("MasterMemoryService.listChangeHistory")(function* (
    masterRoot: string,
    limit = 30,
  ) {
    const entries = yield* withMasterRootLock(
      masterRoot,
      readChangeHistoryUnlocked(masterRoot),
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to read Master change history", {
          masterRoot,
          cause,
        }).pipe(Effect.as([] as ReadonlyArray<MasterChangeHistoryEntry>)),
      ),
    );
    return entries.toReversed().slice(0, Math.max(1, Math.min(limit, CHANGE_HISTORY_MAX_ENTRIES)));
  });

  const beginTurnSnapshot = Effect.fn("MasterMemoryService.beginTurnSnapshot")(function* (
    masterRoot: string,
    runId: RunId,
  ) {
    yield* withMasterRootLock(
      masterRoot,
      Effect.gen(function* () {
        const snapshot = new Map(
          yield* snapshotMasterTrackedFiles({ fileSystem, path, masterRoot }),
        );
        const key = turnSnapshotKey(masterRoot, runId);
        finalizedTurnRuns.delete(key);
        activeTurnSnapshots.delete(key);
        activeTurnSnapshots.set(key, snapshot);
        while (activeTurnSnapshots.size > ACTIVE_TURN_SNAPSHOTS_MAX) {
          const oldest = activeTurnSnapshots.keys().next().value;
          if (oldest === undefined) break;
          activeTurnSnapshots.delete(oldest);
        }
      }),
    );
  });

  const completeTurnSnapshot = Effect.fn("MasterMemoryService.completeTurnSnapshot")(function* (
    masterRoot: string,
    input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly commit: boolean;
      readonly turnFileChanges?: ReadonlyArray<MasterChangeFileDiff>;
    },
  ) {
    return yield* withMasterRootLock(
      masterRoot,
      Effect.gen(function* () {
        const rootPrefix = `${normalizeWorkspacePathKey(masterRoot, path)}\0`;
        const key = turnSnapshotKey(masterRoot, input.runId);
        const beforeSnapshot = activeTurnSnapshots.get(key);
        activeTurnSnapshots.delete(key);
        if (beforeSnapshot === undefined) {
          return { hadSnapshot: finalizedTurnRuns.has(key), recorded: false };
        }
        finalizedTurnRuns.delete(key);
        finalizedTurnRuns.add(key);
        while (finalizedTurnRuns.size > ACTIVE_TURN_SNAPSHOTS_MAX * 2) {
          const oldest = finalizedTurnRuns.values().next().value;
          if (oldest === undefined) break;
          finalizedTurnRuns.delete(oldest);
        }
        if (!input.commit) {
          return { hadSnapshot: true, recorded: false };
        }
        const afterSnapshot = yield* snapshotMasterTrackedFiles({ fileSystem, path, masterRoot });
        let hasConcurrentRuns = false;
        for (const otherKey of activeTurnSnapshots.keys()) {
          if (otherKey.startsWith(rootPrefix)) {
            hasConcurrentRuns = true;
            break;
          }
        }
        const turnFileChanges = input.turnFileChanges ?? [];
        let files: ReadonlyArray<MasterChangeFileDiff>;
        if (hasConcurrentRuns) {
          if (turnFileChanges.length === 0) {
            // Another Master turn is still active; avoid stealing its uncommitted disk edits.
            return { hadSnapshot: true, recorded: false };
          }
          files = turnFileChanges;
        } else {
          const snapshotDiffs = buildMasterChangeFiles(beforeSnapshot, afterSnapshot);
          const diffPathsLower = new Set(snapshotDiffs.map((item) => item.path.toLowerCase()));
          files =
            turnFileChanges.length > 0
              ? [
                  ...snapshotDiffs,
                  ...turnFileChanges.filter((item) => !diffPathsLower.has(item.path.toLowerCase())),
                ]
              : snapshotDiffs;
        }
        if (files.length === 0) {
          return { hadSnapshot: true, recorded: false };
        }
        const now = yield* DateTime.now;
        yield* appendChangeHistoryUnlocked(masterRoot, {
          id: TrimmedNonEmptyString.make(`turn:${DateTime.toEpochMillis(now)}:${input.runId}`),
          kind: "turn",
          createdAt: IsoDateTime.make(DateTime.formatIso(now)),
          threadId: input.threadId,
          runId: input.runId,
          files,
        });
        advanceInFlightSnapshotsUnlocked(
          masterRoot,
          key,
          files.map((file) => [file.path, afterSnapshot.get(file.path) ?? null] as const),
        );
        return { hadSnapshot: true, recorded: true };
      }),
    );
  });

  return {
    appendChangeHistoryUnlocked,
    advanceInFlightSnapshotsUnlocked,
    recordChangeFiles,
    recordManagedFileChange,
    listChangeHistory,
    beginTurnSnapshot,
    completeTurnSnapshot,
  };
}
