import { graphemePrefix } from "@t3tools/shared/graphemes";
import { ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  OrchestrationV2ContextHandoff,
  type OrchestrationV2SideChatKind,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as HistoryReads from "../diagnostics/HistoryReads.ts";

import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffByteCap,
  handoffCoverage,
  historicalMessage,
  limitCommandOutput,
  renderHistory,
  selectHistory,
} from "@t3tools/provider-core/server/handoffBudget";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import { turnItemsSinceContextBoundary } from "./contextBoundary.ts";
import { quoteSlashCommands } from "./ContextHandoffDelivery.ts";
import type {
  HandoffHistoryItem,
  ProjectionStoreV2Shape,
  ProviderSwitchHistoryItem,
} from "./ProjectionStore.ts";

export class ContextHandoffPrepareError extends Schema.TaggedError<ContextHandoffPrepareError>()(
  "ContextHandoffPrepareError",
  {
    threadId: ThreadId,
    targetRunId: RunId,
    fromProviderThreadIds: Schema.Array(ProviderThreadId),
    toProviderThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to prepare context handoff for run ${this.targetRunId} in thread ${this.threadId}.`;
  }
}

export const ContextHandoffServiceV2Error = Schema.Union([ContextHandoffPrepareError]);
export type ContextHandoffServiceV2Error = typeof ContextHandoffServiceV2Error.Type;

export interface ContextHandoffServiceV2Shape {
  readonly prepareLegacyImport: (input: {
    readonly threadId: ThreadId;
    readonly targetRunId: RunId;
    readonly toProviderThreadId: ProviderThreadId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareForkDelta: (input: {
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareProviderHandoff: (input: {
    readonly threadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly runs?: ReadonlyArray<OrchestrationV2Run>;
    readonly strategy: Extract<
      OrchestrationV2ContextHandoff["strategy"],
      "delta_since_target_last_seen" | "full_thread_summary"
    >;
    readonly items: ReadonlyArray<ProviderSwitchHistoryItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  /** Parent activity after the fork point, prepended to a side chat's first provider turn. */
  readonly prepareSideChatContext: (input: {
    readonly threadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: NonNullable<OrchestrationV2ContextHandoff["transferId"]>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly parentItems: ReadonlyArray<string | OrchestrationV2TurnItem>;
    readonly kind?: OrchestrationV2SideChatKind;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  /** Recent parent user messages and latest assistant reply, prepended to a user-started subagent's first turn. */
  readonly prepareSubagentSpawnContext: (input: {
    readonly threadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: NonNullable<OrchestrationV2ContextHandoff["transferId"]>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly parentItems: ReadonlyArray<HandoffHistoryItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff | null, ContextHandoffServiceV2Error>;
}

export class ContextHandoffServiceV2 extends Context.Service<
  ContextHandoffServiceV2,
  ContextHandoffServiceV2Shape
>()("t3/orchestration-v2/ContextHandoffService/ContextHandoffServiceV2") {}

function compactText(text: string, maxLength = 240): string {
  const compacted = text.replace(/\s+/g, " ").trim();
  if (compacted.length <= maxLength) {
    return compacted;
  }
  return `${graphemePrefix(compacted, maxLength - 3)}...`;
}

export function visibleDeltaRunOrdinals(
  projection: { readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal">> },
  items: ReadonlyArray<Pick<OrchestrationV2TurnItem, "runId">>,
): OrchestrationV2ContextHandoff["coveredRunOrdinals"] {
  const ordinalByRunId = new Map(projection.runs.map((run) => [run.id, run.ordinal]));
  let from = Infinity;
  let to = -Infinity;
  for (const item of items) {
    const ordinal = item.runId === null ? undefined : ordinalByRunId.get(item.runId);
    if (ordinal === undefined) continue;
    from = Math.min(from, ordinal);
    to = Math.max(to, ordinal);
  }
  return from === Infinity ? { from: 1, to: 1 } : { from, to };
}

/** Drops rolled-back runs and cancelled queued messages, which are not part of the conversation. */
export function visibleConversationItems(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts">,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> {
  const visible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items,
  });
  return items.filter(visible);
}

type ForkHistoryStore = Pick<
  ProjectionStoreV2Shape,
  "getThreadRecords" | "getForkSourceRunIds" | "getBoundedHandoffItems"
>;
type ForkHistorySource = Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "attempts">;

/** Visible rows of `source`'s own runs through `throughRun` since its latest `/clear` boundary. */
const readOwnHistoryItems = Effect.fn("orchestrationV2.contextHandoff.readOwnHistoryItems")(
  function* (
    projectionStore: ForkHistoryStore,
    source: ForkHistorySource,
    throughRun: Pick<OrchestrationV2Run, "ordinal">,
    fork: OrchestrationV2AppThread,
  ) {
    const inheritedRunIds = new Set(yield* projectionStore.getForkSourceRunIds(fork.id));
    const throughRuns = source.runs
      .filter((run) => run.ordinal <= throughRun.ordinal && inheritedRunIds.has(run.id))
      .map((run) =>
        run.status === "rolled_back"
          ? {
              ...run,
              status: run.startedAt === null ? ("cancelled" as const) : ("completed" as const),
            }
          : run,
      );
    const items = yield* projectionStore.getBoundedHandoffItems(source.thread.id, [
      ...throughRuns.map((run) => run.id),
      ...(source.thread.historyOrigin === "v1_import" ? [null] : []),
    ]);
    const { boundary, turnItems } = turnItemsSinceContextBoundary({
      runs: throughRuns,
      turnItems: items.flatMap((item) => ("unread" in item ? [] : [item])),
    });
    const visible = new Set<HandoffHistoryItem>(
      visibleConversationItems({ runs: throughRuns, attempts: source.attempts }, turnItems),
    );
    const clearedRunIds = new Set(
      throughRuns.filter((run) => run.ordinal < boundary).map((run) => run.id),
    );
    return {
      // Tool rows are hidden only with their run, and no run here is rolled back.
      items: items.filter((item) =>
        "unread" in item
          ? item.runId === null
            ? boundary === 0
            : !clearedRunIds.has(item.runId)
          : visible.has(item),
      ),
      cleared: boundary > 0,
    };
  },
);

/** History `thread` inherited from its fork ancestors, oldest first. */
export const readInheritedHandoffItems = Effect.fn(
  "orchestrationV2.contextHandoff.readInheritedHandoffItems",
)(function* (projectionStore: ForkHistoryStore, thread: OrchestrationV2AppThread) {
  const segments: Array<ReadonlyArray<HandoffHistoryItem>> = [];
  const seen = new Set([thread.id]);
  let current = thread;
  while (current.forkedFrom?.type === "run" && !seen.has(current.forkedFrom.threadId)) {
    const { threadId, runId } = current.forkedFrom;
    seen.add(threadId);
    const source = yield* projectionStore
      .getThreadRecords(threadId, ["runs", "attempts"], {
        throughRunId: runId,
        supersededAttemptsOnly: true,
      })
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
    const forkRun = source?.runs.find((run) => run.id === runId);
    if (source === null || forkRun === undefined) break;
    const own = yield* readOwnHistoryItems(projectionStore, source, forkRun, current);
    segments.unshift(own.items);
    if (own.cleared) break;
    current = source.thread;
  }
  return segments.flat();
});

/** What a portable fork from `throughRun` carries: inherited rows, then its thread's own. */
export const readForkHistoryItems = Effect.fn(
  "orchestrationV2.contextHandoff.readForkHistoryItems",
)(function* (
  projectionStore: ForkHistoryStore,
  throughRun: Pick<OrchestrationV2Run, "id" | "threadId" | "ordinal">,
  fork: OrchestrationV2AppThread,
) {
  const source = yield* projectionStore.getThreadRecords(
    throughRun.threadId,
    ["runs", "attempts"],
    { throughRunId: throughRun.id, supersededAttemptsOnly: true },
  );
  const own = yield* readOwnHistoryItems(projectionStore, source, throughRun, fork);
  const inherited = own.cleared
    ? []
    : yield* readInheritedHandoffItems(projectionStore, source.thread);
  return { runs: source.runs, items: [...inherited, ...own.items] };
});

function summarizeDeltaItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
      return `- User: ${compactText(item.text)}`;
    case "assistant_message":
      return `- Assistant: ${compactText(item.text)}`;
    case "command_execution":
      return `- Command: ${compactText(item.input)}`;
    case "file_change":
      return `- File change: ${compactText(item.changes?.length ? item.changes.map((change) => change.path).join(", ") : item.fileName)}`;
    case "checkpoint":
      return `- Checkpoint: ${item.files.length} files`;
    case "handoff":
      return `- Handoff: ${compactText(item.summary ?? item.strategy)}`;
    default:
      return null;
  }
}

function makeForkDeltaSummary(input: {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): string {
  const itemLines = input.deltaItems.flatMap((item) => {
    const line = summarizeDeltaItem(item);
    return line === null ? [] : [line];
  });
  return [
    "Merge-back context from forked conversation.",
    `Source thread: ${input.sourceThreadId}`,
    `Target thread: ${input.targetThreadId}`,
    `Covered fork runs: ${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}`,
    "",
    "Fork delta:",
    ...(itemLines.length === 0 ? ["- No user-visible delta items."] : itemLines),
  ].join("\n");
}

const SIDE_CHAT_CONTEXT_MAX_CHARS = 8_000;

const SIDE_CHAT_DIGEST_PAGE_SIZE = 32;

/** The item types `summarizeDeltaItem` renders. */
const SIDE_CHAT_DIGEST_TYPES = [
  "user_message",
  "assistant_message",
  "command_execution",
  "file_change",
  "checkpoint",
  "handoff",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

export interface SideChatDigestLine {
  readonly runId: RunId | null;
  readonly line: string;
}

/**
 * Digest lines for the visible parent items of `runIds`, oldest first. Reads newest first and
 * stops once the lines fill the context cap, so parent history past the cap is never loaded.
 */
export const readSideChatDigest = Effect.fn("orchestrationV2.contextHandoff.readSideChatDigest")(
  function* (
    projectionStore: Pick<ProjectionStoreV2Shape, "getTurnItemTail">,
    source: ForkHistorySource,
    runIds: ReadonlyArray<RunId | null>,
  ) {
    const lines: Array<SideChatDigestLine> = [];
    let size = 0;
    let before: Pick<OrchestrationV2TurnItem, "ordinal" | "id"> | undefined;
    while (true) {
      const page = yield* projectionStore.getTurnItemTail(source.thread.id, {
        runIds,
        types: SIDE_CHAT_DIGEST_TYPES,
        limit: SIDE_CHAT_DIGEST_PAGE_SIZE,
        before,
      });
      for (const item of visibleConversationItems(source, page)) {
        const line = summarizeDeltaItem(item);
        if (line === null) continue;
        // A truncated line is a V8 slice that keeps the item's whole text alive. The copy lets the
        // page go, so large messages do not pile up across pages.
        lines.push({
          runId: item.runId,
          line: Buffer.from(line, "utf16le").toString("utf16le"),
        });
        size += line.length + 1;
        // The line that crosses the cap stays in, so the formatter still reports the truncation.
        if (size >= SIDE_CHAT_CONTEXT_MAX_CHARS) return lines.reverse();
      }
      const oldest = page.at(-1);
      if (oldest === undefined || page.length < SIDE_CHAT_DIGEST_PAGE_SIZE) return lines.reverse();
      before = { ordinal: oldest.ordinal, id: oldest.id };
    }
  },
);

/** Oldest first; raw parent items are summarized only until the context cap is reached. */
export function makeSideChatContext(input: {
  readonly parentThreadId: ThreadId;
  readonly digest: ReadonlyArray<string | OrchestrationV2TurnItem>;
  readonly kind?: OrchestrationV2SideChatKind;
}): string {
  if (input.kind === "dream") {
    return "You are running a fresh-context /dream memory and documentation consolidation pass across active Master sessions (no parent thread history is inherited). Read DREAM.md in the working directory if it exists and follow its instructions; otherwise distill durable facts, decisions, and lessons from recent sessions into the project's existing memory or documentation files, prune stale or duplicate notes, and do not continue or redo any active task. Finish with a concise summary of what you changed.";
  }
  const framing =
    "You are in a side chat beside the main thread. The main thread may still be running in the same worktree. Answer the user's questions; do not continue or redo the main thread's task.";
  const header = "Main thread activity since this side chat's starting point:";
  const truncated = "- Earlier items truncated.";
  const footer = `Use t3_thread_read on thread ${input.parentThreadId} to see the main thread's live state.`;
  const kept: Array<string> = [];
  let omitted = false;
  // The cap covers the whole block, so the fixed lines are reserved before any digest line.
  let remaining =
    SIDE_CHAT_CONTEXT_MAX_CHARS - [framing, "", header, truncated, "", footer].join("\n").length;
  for (let index = input.digest.length - 1; index >= 0; index--) {
    const item = input.digest[index]!;
    const line = typeof item === "string" ? item : summarizeDeltaItem(item);
    if (line === null) continue;
    if (line.length + 1 > remaining) {
      omitted = true;
      break;
    }
    kept.unshift(line);
    remaining -= line.length + 1;
  }
  return [
    framing,
    ...(kept.length === 0 ? [] : ["", header, ...(omitted ? [truncated] : []), ...kept]),
    "",
    footer,
  ].join("\n");
}

export const SUBAGENT_SPAWN_RECENT_USER_MESSAGES = 5;
const SUBAGENT_SPAWN_CONTEXT_MAX_CHARS = 16_000;
const SUBAGENT_SPAWN_TRUNCATION_MARKER = "\n...[truncated]...\n";

type SubagentSpawnContextItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_message" | "assistant_message" }
>;

function isSubagentSpawnUserMessage(
  item: HandoffHistoryItem,
): item is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> {
  return (
    "type" in item &&
    item.type === "user_message" &&
    (item.createdBy === undefined || item.createdBy === "user") &&
    item.idleCompaction === undefined &&
    item.text.trim().length > 0
  );
}

function isSubagentSpawnAssistantMessage(
  item: HandoffHistoryItem,
): item is Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> {
  return "type" in item && item.type === "assistant_message" && item.text.trim().length > 0;
}

/** Picks up to the 5 most recent user messages and the latest assistant message in chronological order. */
export function selectSubagentSpawnContextItems(parentItems: ReadonlyArray<HandoffHistoryItem>): {
  readonly items: ReadonlyArray<SubagentSpawnContextItem>;
  readonly userCount: number;
  readonly hasAssistant: boolean;
} {
  const pickedIndices: Array<number> = [];
  let userCount = 0;
  let hasAssistant = false;
  for (let index = parentItems.length - 1; index >= 0; index--) {
    const item = parentItems[index]!;
    if (userCount < SUBAGENT_SPAWN_RECENT_USER_MESSAGES && isSubagentSpawnUserMessage(item)) {
      pickedIndices.push(index);
      userCount += 1;
    } else if (!hasAssistant && isSubagentSpawnAssistantMessage(item)) {
      pickedIndices.push(index);
      hasAssistant = true;
    }
    if (userCount >= SUBAGENT_SPAWN_RECENT_USER_MESSAGES && hasAssistant) {
      break;
    }
  }
  pickedIndices.reverse();
  return {
    items: pickedIndices.map((index) => parentItems[index] as SubagentSpawnContextItem),
    userCount,
    hasAssistant,
  };
}

function truncateContextBody(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= SUBAGENT_SPAWN_TRUNCATION_MARKER.length + 2) {
    if (maxChars <= 0) return "";
    const end =
      text.charCodeAt(maxChars - 1) >= 0xd800 && text.charCodeAt(maxChars - 1) <= 0xdbff
        ? maxChars - 1
        : maxChars;
    return text.slice(0, end);
  }
  const available = maxChars - SUBAGENT_SPAWN_TRUNCATION_MARKER.length;
  const headBudget = Math.ceil(available * 0.65);
  const tailBudget = available - headBudget;
  let headEnd = headBudget;
  if (
    headEnd > 0 &&
    text.charCodeAt(headEnd - 1) >= 0xd800 &&
    text.charCodeAt(headEnd - 1) <= 0xdbff
  ) {
    headEnd -= 1;
  }
  let tailStart = text.length - tailBudget;
  if (
    tailStart < text.length &&
    text.charCodeAt(tailStart) >= 0xdc00 &&
    text.charCodeAt(tailStart) <= 0xdfff
  ) {
    tailStart += 1;
  }
  return `${text.slice(0, headEnd).trimEnd()}${SUBAGENT_SPAWN_TRUNCATION_MARKER}${text.slice(tailStart).trimStart()}`;
}

function makeSubagentSpawnContext(input: {
  readonly parentThreadId: ThreadId;
  readonly parentItems: ReadonlyArray<HandoffHistoryItem>;
}): string | null {
  const { items } = selectSubagentSpawnContextItems(input.parentItems);
  if (items.length === 0) return null;

  const framing = `You were started as a subagent from parent thread ${input.parentThreadId}. Below are the most recent user messages (up to ${SUBAGENT_SPAWN_RECENT_USER_MESSAGES}) and the latest assistant message from the parent thread for background context only. Focus on the user's request below; do not redo the parent thread's work.`;
  const footer = `Use t3_thread_read on thread ${input.parentThreadId} if you need earlier context from the parent thread.`;
  const entries = items.map((item) => ({
    isAssistant: item.type === "assistant_message",
    label: item.type === "assistant_message" ? "Assistant (latest)" : "User",
    body: quoteSlashCommands(item.text.trim()),
  }));

  const fixedLength =
    framing.length +
    2 +
    footer.length +
    2 +
    entries.reduce((sum, entry) => sum + entry.label.length + 2, 0) +
    Math.max(0, entries.length - 1) * 2;
  const bodyBudget = Math.max(0, SUBAGENT_SPAWN_CONTEXT_MAX_CHARS - fixedLength);

  const allocations = entries.map((entry) => entry.body.length);
  const totalBodyChars = allocations.reduce((sum, length) => sum + length, 0);
  if (totalBodyChars > bodyBudget) {
    const assistantIndex = entries.findIndex((entry) => entry.isAssistant);
    const userIndices = entries.flatMap((entry, index) => (entry.isAssistant ? [] : [index]));
    const totalUserChars = userIndices.reduce((sum, index) => sum + entries[index]!.body.length, 0);
    let remainingUserBudget = bodyBudget;
    if (assistantIndex !== -1) {
      const assistantLen = entries[assistantIndex]!.body.length;
      const assistantCap =
        userIndices.length === 0
          ? bodyBudget
          : Math.max(Math.floor(bodyBudget / 2), bodyBudget - totalUserChars);
      const assistantAlloc = Math.min(assistantLen, assistantCap);
      allocations[assistantIndex] = assistantAlloc;
      remainingUserBudget = Math.max(0, bodyBudget - assistantAlloc);
    }
    const sortedUserIndices = [...userIndices].sort(
      (left, right) => entries[left]!.body.length - entries[right]!.body.length,
    );
    let remainingCount = sortedUserIndices.length;
    for (const index of sortedUserIndices) {
      const fairShare = Math.floor(remainingUserBudget / remainingCount);
      const alloc = Math.min(entries[index]!.body.length, fairShare);
      allocations[index] = alloc;
      remainingUserBudget -= alloc;
      remainingCount -= 1;
    }
  }

  const sections = entries.map(
    (entry, index) => `${entry.label}:\n${truncateContextBody(entry.body, allocations[index]!)}`,
  );
  return [framing, ...sections, footer].join("\n\n");
}

/** Side chat context is prepended to the provider prompt, never replayed as budgeted history. */
export const isSideChatContextHandoff = (handoff: OrchestrationV2ContextHandoff): boolean =>
  handoff.strategy === "manual_context" && handoff.transferId != null;

function makeLegacyImportSummary(items: ReadonlyArray<OrchestrationV2TurnItem>): string {
  const sections = items.flatMap((item) => {
    switch (item.type) {
      case "user_message":
        return [{ label: "User", body: item.text }];
      case "assistant_message":
        return [{ label: "Assistant", body: item.text }];
      default:
        return [];
    }
  });
  const header =
    "Imported conversation history from before this thread ran here. Use it as context; do not repeat it unless the user asks.";
  const maxChars = 32_000;
  const selected: Array<string> = [];
  let remaining = maxChars - header.length - 2;
  for (const section of sections.toReversed()) {
    if (remaining <= 0) break;
    const fullSection = `${section.label}:\n${section.body}`;
    if (fullSection.length <= remaining) {
      selected.unshift(fullSection);
      remaining -= fullSection.length + 2;
      continue;
    }

    const prefix = `${section.label}:\n... `;
    const bodyBudget = remaining - prefix.length;
    if (bodyBudget <= 0) break;

    const initialStart = section.body.length - bodyBudget;
    let bodyStart = Math.max(0, initialStart);
    if (
      bodyStart > 0 &&
      !/\s/.test(section.body[bodyStart - 1] ?? "") &&
      !/\s/.test(section.body[bodyStart] ?? "")
    ) {
      const nextWhitespace = section.body.slice(bodyStart).search(/\s/);
      if (nextWhitespace !== -1) {
        bodyStart += nextWhitespace;
      }
    }
    const codeUnitAtStart = section.body.charCodeAt(bodyStart);
    const codeUnitBeforeStart = section.body.charCodeAt(bodyStart - 1);
    if (
      codeUnitAtStart >= 0xdc00 &&
      codeUnitAtStart <= 0xdfff &&
      codeUnitBeforeStart >= 0xd800 &&
      codeUnitBeforeStart <= 0xdbff
    ) {
      bodyStart += 1;
    }
    const bodySuffix = section.body.slice(bodyStart).trimStart();
    if (bodySuffix.length > 0) selected.unshift(`${prefix}${bodySuffix}`);
    break;
  }
  return [header, ...selected].join("\n\n");
}

function escapeHandoffJson(value: Record<string, string>): string {
  return JSON.stringify(value)
    .replaceAll("&", "\\u0026")
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
}

function withContextSources(
  item: OrchestrationV2TurnItem,
  attachmentsDir: string,
): OrchestrationV2TurnItem {
  if (item.type !== "user_message" || (!item.context && item.attachments.length === 0)) return item;

  const referenced = new Set(
    collectComposerContextReferences(item.text)
      .filter((ref) => ref.kind === "response" || ref.kind === "thread")
      .map((ref) => `${ref.kind}:${ref.contextId}`),
  );

  const emitted = new Set<string>();
  let text = item.text;
  for (const record of item.context?.records ?? []) {
    const key = `${record.kind}:${record.contextId}`;
    if (!referenced.has(key) || emitted.has(key)) continue;
    if (record.kind === "response" && "citation" in record) {
      const { threadId, environmentId } = record.citation;
      const source = escapeHandoffJson({ threadId, environmentId, itemId: record.itemId });
      text += `\n[Reply ${record.contextId}: t3_thread_read(${source})]`;
      emitted.add(key);
    } else if (record.kind === "thread" && "threadId" in record) {
      const { threadId, environmentId } = record;
      const source = escapeHandoffJson({ threadId, environmentId });
      text += `\n[Thread ${record.contextId}: t3_thread_read(${source})]`;
      emitted.add(key);
    }
  }
  text += pastedTextSources(item, attachmentsDir);
  return text === item.text ? item : { ...item, text };
}

export function pastedTextSources(
  item: Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
  attachmentsDir: string,
): string {
  let text = "";
  for (const attachment of item.attachments) {
    if (
      attachment.type !== "file" ||
      !("source" in attachment) ||
      attachment.source?._tag !== "pasted-text"
    )
      continue;
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    if (path !== null) text += `\n[Pasted text: ${escapeHandoffJson({ path })}]`;
  }
  return text;
}

const makeContextHandoffService = Effect.fn("orchestrationV2.ContextHandoffService.layer")(
  function* () {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const observe = yield* HistoryReads.HistoryReads;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const historyBudget = handoffByteCap(
      yield* handoffTokenCapConfig.pipe(Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP)),
    );

    const prepareLegacyImport = Effect.fn("orchestrationV2.contextHandoff.prepareLegacyImport")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly targetRunId: RunId;
        readonly toProviderThreadId: ProviderThreadId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.threadId,
            fromProviderInstanceId: ProviderInstanceId.make("legacy"),
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.threadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: [],
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const coverage = handoffCoverage({ ...input, coveredRunOrdinals: { from: 1, to: 1 } });
        const selected = selectHistory({
          messages: input.items.flatMap((item) => {
            const message = historicalMessage(limitCommandOutput(item));
            return message === null ? [] : [message];
          }),
          coverage,
          budget: historyBudget,
        });
        observe?.("handoff", input.items, selected.messages);
        return {
          id: handoffId,
          transferId: null,
          threadId: input.threadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeLegacyImportSummary(input.items),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareForkDelta = Effect.fn("orchestrationV2.contextHandoff.prepareForkDelta")(
      function* (input: {
        readonly sourceThreadId: ThreadId;
        readonly targetThreadId: ThreadId;
        readonly targetRunId: RunId;
        readonly transferId: OrchestrationV2ContextHandoff["transferId"];
        readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
        readonly toProviderThreadId: ProviderThreadId;
        readonly fromProviderInstanceId: ProviderInstanceId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
        readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.targetThreadId,
            fromProviderInstanceId: input.fromProviderInstanceId,
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.targetThreadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const coverage = handoffCoverage({
          threadId: input.sourceThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          items: input.deltaItems,
        });
        const selected = selectHistory({
          messages: input.deltaItems.flatMap((item) => {
            const message = historicalMessage(
              limitCommandOutput(withContextSources(item, attachmentsDir)),
            );
            return message === null ? [] : [message];
          }),
          coverage,
          budget: historyBudget,
        });
        observe?.("handoff", input.deltaItems, selected.messages);
        return {
          id: handoffId,
          transferId: input.transferId,
          threadId: input.targetThreadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          strategy: "fork_delta_summary",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeForkDeltaSummary(input),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareProviderHandoff = Effect.fn(
      "orchestrationV2.contextHandoff.prepareProviderHandoff",
    )(function* (input: {
      readonly threadId: ThreadId;
      readonly targetRunId: RunId;
      readonly transferId: OrchestrationV2ContextHandoff["transferId"];
      readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
      readonly toProviderThreadId: ProviderThreadId;
      readonly fromProviderInstanceId: ProviderInstanceId;
      readonly toProviderInstanceId: ProviderInstanceId;
      readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
      readonly runs?: ReadonlyArray<OrchestrationV2Run>;
      readonly strategy: Extract<
        OrchestrationV2ContextHandoff["strategy"],
        "delta_since_target_last_seen" | "full_thread_summary"
      >;
      readonly items: ReadonlyArray<ProviderSwitchHistoryItem>;
      readonly createdAt: DateTime.Utc;
    }) {
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      const runsById = new Map(input.runs?.map((run) => [run.id, run]));
      const unread = input.items.filter((item) => "unread" in item);
      // Items come oldest first, so the last one of a run sets how far its unread rows reach.
      const omittedRuns = new Map(
        unread.flatMap((item) => (item.runId === null ? [] : [[item.runId, item.ordinal]])),
      );
      const coverage = handoffCoverage(input);
      const selected = selectHistory({
        messages: input.items.flatMap((item) => {
          if ("skipped" in item || "unread" in item) return [];
          const message = historicalMessage(
            limitCommandOutput(withContextSources(item, attachmentsDir)),
          );
          if (message === null) return [];
          const run = item.runId === null ? undefined : runsById.get(item.runId);
          if (!run) return [message];
          const usageLimitResume =
            run.usageLimitContinuationOfRunId !== undefined &&
            item.type === "user_message" &&
            item.messageId === run.userMessageId;
          return [
            {
              ...message,
              runStatus: run.status,
              ...(usageLimitResume ? { usageLimitResume: true } : {}),
            },
          ];
        }),
        coverage,
        omittedItems: unread.length,
        budget: historyBudget,
      });
      observe?.("handoff", input.items, selected.messages);
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: input.strategy,
        status: "ready",
        summaryMessageId: null,
        summaryText: renderHistory(selected.messages, selected.context),
        history: {
          messages: selected.messages,
          coverage,
          omittedItems: selected.omittedItems,
          omittedItemIds: selected.omittedItemIds,
          ...(omittedRuns.size === 0
            ? {}
            : {
                omittedRuns: Array.from(omittedRuns, ([runId, throughOrdinal]) => ({
                  runId,
                  throughOrdinal,
                })),
              }),
        },
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    const prepareSideChatContext = Effect.fn(
      "orchestrationV2.contextHandoff.prepareSideChatContext",
    )(function* (input: Parameters<ContextHandoffServiceV2Shape["prepareSideChatContext"]>[0]) {
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: [],
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: [],
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: "manual_context",
        status: "ready",
        summaryMessageId: null,
        summaryText: makeSideChatContext({
          parentThreadId: input.parentThreadId,
          digest: input.parentItems,
          ...(input.kind === undefined ? {} : { kind: input.kind }),
        }),
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    const prepareSubagentSpawnContext = Effect.fn(
      "orchestrationV2.contextHandoff.prepareSubagentSpawnContext",
    )(function* (
      input: Parameters<ContextHandoffServiceV2Shape["prepareSubagentSpawnContext"]>[0],
    ) {
      const summaryText = makeSubagentSpawnContext({
        parentThreadId: input.parentThreadId,
        parentItems: input.parentItems,
      });
      if (summaryText === null) return null;
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: [],
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: [],
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: "manual_context",
        status: "ready",
        summaryMessageId: null,
        summaryText,
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    return ContextHandoffServiceV2.of({
      prepareLegacyImport,
      prepareForkDelta,
      prepareProviderHandoff,
      prepareSideChatContext,
      prepareSubagentSpawnContext,
    });
  },
);

export const layer = Layer.effect(ContextHandoffServiceV2, makeContextHandoffService());
