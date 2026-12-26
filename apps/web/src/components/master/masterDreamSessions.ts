import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MasterChangeHistoryEntry } from "@t3tools/contracts/master";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

export interface MasterDreamSessionItem {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly updatedAt: string;
  readonly running: boolean;
}

export function deriveMasterDreamSessions(input: {
  readonly dreamShells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly changeHistory: ReadonlyArray<MasterChangeHistoryEntry>;
  readonly fallbackTitle: string;
}): ReadonlyArray<MasterDreamSessionItem> {
  const sessions: Array<MasterDreamSessionItem> = input.dreamShells
    .filter((shell) => shell.deletedAt === null && shell.lineage.sideChatKind === "dream")
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    )
    .map((shell) => ({
      threadId: shell.id,
      title: shell.title,
      updatedAt: DateTime.formatIso(shell.updatedAt),
      running:
        shell.status === "running" ||
        shell.status === "starting" ||
        shell.status === "preparing" ||
        shell.status === "queued" ||
        shell.status === "waiting",
    }));

  const seen = new Set<ThreadId>(sessions.map((entry) => entry.threadId));
  for (const entry of input.changeHistory) {
    if (entry.kind !== "dream" || !entry.threadId || seen.has(entry.threadId)) continue;
    seen.add(entry.threadId);
    sessions.push({
      threadId: entry.threadId,
      title: entry.summary ?? input.fallbackTitle,
      updatedAt: entry.createdAt,
      running: false,
    });
  }
  return sessions;
}
