import type {
  MasterChangeHistoryEntry,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface MasterDreamSessionItem {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly updatedAt: string;
  readonly running: boolean;
}

export function deriveMasterDreamSessions(input: {
  readonly relationshipShells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly masterThreadId: ThreadId;
  readonly changeHistory: ReadonlyArray<MasterChangeHistoryEntry>;
  readonly fallbackTitle: string;
}): ReadonlyArray<MasterDreamSessionItem> {
  const sessions: Array<MasterDreamSessionItem> = input.relationshipShells
    .filter(
      (shell) =>
        shell.lineage.parentThreadId === input.masterThreadId &&
        shell.lineage.sideChatKind === "dream",
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    )
    .map((shell) => ({
      threadId: shell.id,
      title: shell.title,
      updatedAt: DateTime.formatIso(shell.updatedAt),
      running:
        shell.status === "running" || shell.status === "starting" || shell.status === "preparing",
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
