import type { EnvironmentId, MasterChangeHistoryEntry } from "@t3tools/contracts";
import { masterSectionForRelativePath } from "@t3tools/shared/masterPaths";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export type MasterChangeBadgeBucket = "constitution" | "principles" | "memory" | "dream";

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
    latestAtMs,
    latestEntry,
  };
}

interface MasterChangeBadgeStoreState {
  readonly seenAtMsByKey: Readonly<Record<string, number>>;
  readonly markSeen: (
    environmentId: EnvironmentId,
    bucket: MasterChangeBadgeBucket,
    atMs: number,
  ) => void;
}

export const useMasterChangeBadgeStore = create<MasterChangeBadgeStoreState>()(
  persist(
    (set) => ({
      seenAtMsByKey: {},
      markSeen: (environmentId, bucket, atMs) => {
        if (atMs <= 0) return;
        const key = bucketKey(environmentId, bucket);
        set((state) => {
          const current = state.seenAtMsByKey[key] ?? 0;
          if (current >= atMs) return state;
          return {
            seenAtMsByKey: {
              ...state.seenAtMsByKey,
              [key]: atMs,
            },
          };
        });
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
