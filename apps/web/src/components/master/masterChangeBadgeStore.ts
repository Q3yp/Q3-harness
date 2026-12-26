import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MasterChangeHistoryEntry } from "@t3tools/contracts/master";
import { masterSectionForRelativePath } from "@t3tools/shared/masterPaths";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export type MasterChangeBadgeBucket = "constitution" | "principles" | "memory" | "dream";

export interface MasterChangeWindow {
  readonly sinceMs: number;
  readonly untilMs: number;
}

const STORAGE_KEY = "t3code:master-change-badges:v1";

function bucketKey(environmentId: EnvironmentId, bucket: MasterChangeBadgeBucket): string {
  return `${environmentId}:${bucket}`;
}

export function parseChangeTimestampMs(createdAt: string): number {
  const parsed = Date.parse(createdAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function filterChangeHistoryForBucket(
  entries: ReadonlyArray<MasterChangeHistoryEntry>,
  bucket: MasterChangeBadgeBucket,
): ReadonlyArray<MasterChangeHistoryEntry> {
  if (bucket === "dream") {
    return entries.filter((entry) => entry.kind === "dream" && entry.files.length > 0);
  }
  const scoped: Array<MasterChangeHistoryEntry> = [];
  for (const entry of entries) {
    const matchingFiles = entry.files.filter(
      (file) => masterSectionForRelativePath(file.path) === bucket,
    );
    if (matchingFiles.length === 0) continue;
    scoped.push({
      ...entry,
      files: matchingFiles,
    });
  }
  return scoped;
}

export function resolveBucketUnreadState(
  entries: ReadonlyArray<MasterChangeHistoryEntry>,
  bucket: MasterChangeBadgeBucket,
  seenAtMs: number,
): {
  readonly hasUnread: boolean;
  readonly hasHistory: boolean;
  readonly latestAtMs: number;
  readonly latestEntry: MasterChangeHistoryEntry | null;
} {
  const scoped = filterChangeHistoryForBucket(entries, bucket);
  let latestEntry: MasterChangeHistoryEntry | null = null;
  let latestAtMs = 0;
  for (const entry of scoped) {
    if (entry.kind === "edit") continue;
    const timestamp = parseChangeTimestampMs(entry.createdAt);
    if (latestEntry === null || timestamp > latestAtMs) {
      latestEntry = entry;
      latestAtMs = timestamp;
    }
  }
  return {
    hasUnread: latestEntry !== null && latestAtMs > seenAtMs,
    hasHistory: latestEntry !== null,
    latestAtMs,
    latestEntry,
  };
}

/**
 * Selects the chronological entries (oldest -> newest) belonging to a bucket's change window.
 * Excludes manual UI edits (`kind === "edit"`) and falls back to the latest non-edit entry when
 * no window is recorded or all entries in the saved window have rotated out of history.
 */
export function selectBucketWindowEntries(
  entries: ReadonlyArray<MasterChangeHistoryEntry>,
  bucket: MasterChangeBadgeBucket | null,
  window: MasterChangeWindow | null,
): ReadonlyArray<MasterChangeHistoryEntry> {
  const scoped = bucket !== null ? filterChangeHistoryForBucket(entries, bucket) : entries;
  const nonEdit = scoped.filter((entry) => entry.kind !== "edit");
  if (nonEdit.length === 0) return [];

  const chronological = nonEdit.toReversed();
  if (window !== null) {
    const matched = chronological.filter((entry) => {
      const ts = parseChangeTimestampMs(entry.createdAt);
      return ts > window.sinceMs && ts <= window.untilMs;
    });
    if (matched.length > 0) return matched;
  }

  return [chronological[chronological.length - 1]!];
}

interface MasterChangeBadgeStoreState {
  readonly seenAtMsByKey: Readonly<Record<string, number>>;
  readonly lastViewedWindowByKey: Readonly<Record<string, MasterChangeWindow>>;
  readonly markSeen: (
    environmentId: EnvironmentId,
    bucket: MasterChangeBadgeBucket,
    atMs: number,
  ) => MasterChangeWindow | null;
}

export const useMasterChangeBadgeStore = create<MasterChangeBadgeStoreState>()(
  persist(
    (set, get) => ({
      seenAtMsByKey: {},
      lastViewedWindowByKey: {},
      markSeen: (environmentId, bucket, atMs) => {
        if (atMs <= 0) return null;
        const key = bucketKey(environmentId, bucket);
        const state = get();
        const current = state.seenAtMsByKey[key] ?? 0;
        if (current >= atMs) {
          return state.lastViewedWindowByKey[key] ?? null;
        }
        const window: MasterChangeWindow = { sinceMs: current, untilMs: atMs };
        set({
          seenAtMsByKey: {
            ...state.seenAtMsByKey,
            [key]: atMs,
          },
          lastViewedWindowByKey: {
            ...state.lastViewedWindowByKey,
            [key]: window,
          },
        });
        return window;
      },
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => localStorage),
    },
  ),
);

export function selectBucketSeenAtMs(
  state: MasterChangeBadgeStoreState,
  environmentId: EnvironmentId,
  bucket: MasterChangeBadgeBucket,
): number {
  return state.seenAtMsByKey[bucketKey(environmentId, bucket)] ?? 0;
}

export function selectBucketLastViewedWindow(
  state: MasterChangeBadgeStoreState,
  environmentId: EnvironmentId,
  bucket: MasterChangeBadgeBucket,
): MasterChangeWindow | null {
  return state.lastViewedWindowByKey[bucketKey(environmentId, bucket)] ?? null;
}
