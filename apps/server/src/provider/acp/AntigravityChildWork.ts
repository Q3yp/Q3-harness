// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite reads the native session database read-only.
import * as NodeSqlite from "node:sqlite";

import type { OrchestrationV2NativeChildWork } from "@t3tools/contracts";
import type { AcpSubagentTranscriptEntry } from "@t3tools/provider-acp/server/adapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  findInvokeRecord,
  NATIVE_ID,
  protoFields,
  type BatchLaunch,
  type InvokeRecord,
} from "./AntigravityStepProto.ts";
import {
  detachedLaunchCall,
  findDetachedInvokeRecord,
  hasUnreadWakingInboxMessage,
  HIGH_PRIORITY_MESSAGE,
  instructedSinceReport,
  listDetachedChildIds,
  LOW_PRIORITY_MESSAGE,
  MAX_DETACHED_CHILDREN,
  readDetachedSubagent,
  readDiskSwarmMembersByConversationId,
  readInbox,
  readLastReportTimes,
  type ChildMessage,
} from "./AntigravitySwarmRoster.ts";
import {
  BATCH_TRANSCRIPT_BYTES,
  decodeArgument,
  latestPlannerModel,
  readChildTranscript,
  readChildTranscriptRaw,
  readLastTranscriptLine,
  readTranscriptTail,
  TRANSCRIPT_BYTE_CAP,
  transcriptToSubagentEntries,
} from "./AntigravityTranscriptProjection.ts";

export {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  protoFields,
  transcriptToSubagentEntries,
};

class AntigravityChildWorkReadError extends Schema.TaggedError<AntigravityChildWorkReadError>()(
  "AntigravityChildWorkReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read Antigravity subagent records.";
  }
}

async function resolveAntigravityInvokeRecord(
  profileRoot: string,
  input: {
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly childSessionId?: string | null | undefined;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
  },
): Promise<InvokeRecord | undefined> {
  const detached = await findDetachedInvokeRecord(
    profileRoot,
    input.rootSessionId,
    input.nativeTaskId,
  );
  if (detached !== undefined) return detached;
  if (input.childSessionId != null && NATIVE_ID.test(input.childSessionId)) {
    return {
      toolCallId: input.nativeTaskId,
      launches: [{ role: input.launch.title ?? "", prompt: input.launch.prompt }],
      children: [{ conversationId: input.childSessionId }],
    };
  }
  const databasePath = (
    await antigravityManagedPath(
      profileRoot,
      ["antigravity-acp", "conversations", `${input.rootSessionId}.db`],
      "file",
    )
  )?.path;
  if (databasePath === undefined) return undefined;
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    return findInvokeRecord(database, input);
  } finally {
    database.close();
  }
}

interface SubagentTranscript {
  readonly entries: ReadonlyArray<AcpSubagentTranscriptEntry>;
  readonly model?: string | undefined;
}

/**
 * Reads standard timeline entries (thinking, typed tool calls, messages, errors) from the native
 * Antigravity child transcript(s) launched by a subagent call. Fails closed to an empty array.
 */
export const readAntigravitySubagentTranscript = Effect.fn("readAntigravitySubagentTranscript")(
  function* (input: {
    readonly profileDirectory: string;
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly childSessionId?: string | null | undefined;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
    readonly finalize?: boolean | undefined;
  }): Effect.fn.Return<SubagentTranscript> {
    if (!NATIVE_ID.test(input.rootSessionId)) return { entries: [] };
    const read = async (): Promise<SubagentTranscript> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return { entries: [] };
      const record = await resolveAntigravityInvokeRecord(profileRoot, input);
      if (record === undefined) return { entries: [] };
      const { launches, children } = record;
      const byteCap = Math.min(
        TRANSCRIPT_BYTE_CAP,
        Math.floor(BATCH_TRANSCRIPT_BYTES / Math.max(1, children.length)),
      );
      const multiChild = children.length > 1;
      const perChild = await Promise.all(
        children.map(async (child, index) => {
          const raw = await readChildTranscriptRaw(profileRoot, child, byteCap).catch(
            () => undefined,
          );
          if (raw === undefined || raw.contents.length === 0)
            return { entries: [], model: undefined };
          const launch = launches[index];
          // Prefix even a lone child, so its item ids hold when a sibling appears later.
          const entries = transcriptToSubagentEntries(raw.contents, {
            prompt: launch?.prompt ?? input.launch.prompt,
            childPrefix: `${child.conversationId}:`,
            childLabel: multiChild ? launch?.role || child.conversationId : undefined,
            finalize: input.finalize,
          }).map((entry) => ({ ...entry, childKey: child.conversationId }));
          return { entries, model: latestPlannerModel(raw.contents) };
        }),
      );
      // A batch's children share one subagent record, so it names a model only when they agree.
      const models = new Set(perChild.flatMap((child) => child.model ?? []));
      const model = models.size === 1 ? [...models][0] : undefined;
      if (!multiChild) return { entries: perChild.flatMap((child) => child.entries), model };
      // Undated entries inherit their child's previous timestamp so the comparator stays total.
      const entries = perChild
        .flatMap((child) => {
          let lastMs = 0;
          return child.entries.map((entry) => {
            lastMs =
              entry.createdAt === undefined ? lastMs : DateTime.toEpochMillis(entry.createdAt);
            return { entry, ms: lastMs };
          });
        })
        .map((keyed, position) => ({ ...keyed, position }))
        .sort((left, right) => left.ms - right.ms || left.position - right.position)
        .map(({ entry }) => entry);
      return { entries, model };
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed((): SubagentTranscript => ({ entries: [] })));
  },
);

/** Children a subagent tool call launched, proven by the parent's own session record. */
export const readAntigravityChildWork = Effect.fn("readAntigravityChildWork")(function* (input: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  readonly nativeTaskId: string;
  readonly launch: BatchLaunch;
  /** The thread's other Antigravity batches from this instance. */
  readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
}) {
  if (!NATIVE_ID.test(input.rootSessionId)) return [];
  return yield* Effect.tryPromise({
    try: async (): Promise<ReadonlyArray<OrchestrationV2NativeChildWork>> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return [];
      const record = await resolveAntigravityInvokeRecord(profileRoot, input);
      if (record === undefined) return [];
      const { launches, children } = record;
      // One budget for the whole batch, so the response stays small however many children ran.
      const byteCap = Math.min(
        TRANSCRIPT_BYTE_CAP,
        Math.floor(BATCH_TRANSCRIPT_BYTES / Math.max(1, children.length)),
      );
      return Promise.all(
        children.map(async (child, index) => {
          const transcript = await readChildTranscript(
            profileRoot,
            child,
            launches[index]?.prompt ?? "",
            byteCap,
          ).catch(() => undefined);
          return {
            conversationId: child.conversationId,
            role: launches[index]?.role ?? "",
            prompt: launches[index]?.prompt ?? "",
            steps: transcript?.steps ?? null,
            truncated: transcript?.truncated ?? false,
          };
        }),
      );
    },
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  });
});

/**
 * The model named on the latest `PLANNER_RESPONSE` since the last user prompt in the session's
 * `transcript.jsonl` tail. agy reports the model it ran only there, not over ACP.
 */
export const readAntigravityExecutedModel = Effect.fn("readAntigravityExecutedModel")(
  function* (input: { readonly profileDirectory: string; readonly sessionId: string }) {
    if (!NATIVE_ID.test(input.sessionId)) return undefined;
    const read = async (): Promise<string | undefined> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return undefined;
      const raw = await readTranscriptTail({
        profileRoot,
        conversationId: input.sessionId,
        byteCap: TRANSCRIPT_BYTE_CAP,
      });
      if (raw === undefined || raw.contents.length === 0) return undefined;
      return latestPlannerModel(raw.contents, { stopAtUserInput: true });
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => undefined));
  },
);

/**
 * True when `agy` has a high-priority wake queued in the session's inbox or already dequeued as
 * the trailing `SYSTEM_MESSAGE` step in `transcript.jsonl` with no `PLANNER_RESPONSE` yet.
 * Fails closed when records are missing, linked, or unreadable.
 */
export const readAntigravityPendingReply = Effect.fn("readAntigravityPendingReply")(
  function* (input: { readonly profileDirectory: string; readonly sessionId: string }) {
    if (!NATIVE_ID.test(input.sessionId)) return false;
    const read = async (): Promise<boolean> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return false;
      if (await hasUnreadWakingInboxMessage(profileRoot, input.sessionId)) return true;
      const lastStep = await readLastTranscriptLine(profileRoot, input.sessionId);
      if (lastStep === undefined || lastStep.type !== "SYSTEM_MESSAGE") return false;
      return (
        lastStep.content === undefined ||
        lastStep.content.includes(`priority=${HIGH_PRIORITY_MESSAGE}`) ||
        !lastStep.content.includes(`priority=${LOW_PRIORITY_MESSAGE}`)
      );
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => false));
  },
);

/**
 * agy 1.5 children outlive their `invoke_subagent` call and the agent reports no end for them:
 * a child is done, or waits for guidance, once its message or idle notice is in the parent's
 * inbox or its record says it was killed. Returns the launching tool call ids of children with neither; none when the
 * records prove nothing.
 */
export const readAntigravityChildrenAtWork = Effect.fn("readAntigravityChildrenAtWork")(
  function* (input: {
    readonly profileDirectory: string;
    readonly rootSessionId: string;
    readonly toolCallIds: ReadonlyArray<string>;
    readonly childSessionIds?: ReadonlyMap<string, string>;
  }) {
    if (!NATIVE_ID.test(input.rootSessionId) || input.toolCallIds.length === 0) return [];
    const read = async (): Promise<ReadonlyArray<string>> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return [];
      const detachedChildIds = await listDetachedChildIds(profileRoot, input.rootSessionId);
      const swarmMembers = await readDiskSwarmMembersByConversationId(
        profileRoot,
        input.rootSessionId,
      );
      if (detachedChildIds === undefined && swarmMembers.size === 0) return [];
      const childIds = new Set<string>();
      let swarmCount = 0;
      for (const [convId, member] of swarmMembers) {
        if (member.killed || member.parked || member.stopped) continue;
        if (swarmCount >= MAX_DETACHED_CHILDREN) break;
        swarmCount += 1;
        childIds.add(convId);
      }
      for (const convId of detachedChildIds ?? []) {
        childIds.add(convId);
      }
      let reported: ReadonlyMap<string | undefined, number> | null | undefined;
      const getReported = async (): Promise<ReadonlyMap<string | undefined, number> | null> => {
        if (reported === undefined) {
          try {
            reported = await readLastReportTimes(profileRoot, input.rootSessionId);
          } catch {
            // Fail closed for classic children without discarding confirmed roster matches.
            reported = null;
          }
        }
        return reported;
      };
      const taskIdsByChildSessionId = new Map<string, Array<string>>();
      if (input.childSessionIds !== undefined) {
        for (const [taskId, childSessionId] of input.childSessionIds) {
          if (!input.toolCallIds.includes(taskId)) continue;
          const list = taskIdsByChildSessionId.get(childSessionId);
          if (list === undefined) taskIdsByChildSessionId.set(childSessionId, [taskId]);
          else list.push(taskId);
        }
      }
      const atWork = new Set<string>();
      for (const childId of childIds) {
        const swarmMember = swarmMembers.get(childId);
        if (
          swarmMember !== undefined &&
          (swarmMember.killed || swarmMember.parked || swarmMember.stopped)
        ) {
          continue;
        }
        // `manage_subagents` kill only marks the record; a killed child never reports.
        const subagent = await readDetachedSubagent(profileRoot, input.rootSessionId, childId);
        if (subagent?.state === "SUBAGENT_STATE_KILLED") continue;
        let childMessages: ReadonlyArray<ChildMessage> | undefined;
        // Swarm workers report board notices into the coordinator inbox while still active;
        // live roster state in members.json takes precedence over historical inbox entries.
        if (swarmMember === undefined) {
          const reportedAt = await getReported();
          if (reportedAt === null) continue;
          if (reportedAt.has(childId)) {
            try {
              childMessages = await readInbox(profileRoot, childId);
            } catch {
              continue;
            }
            if (!instructedSinceReport(reportedAt, childId, childMessages, input.rootSessionId)) {
              continue;
            }
          }
        }
        let matchedDirectly = false;
        const directTaskId = `swarm:${childId}`;
        if (input.toolCallIds.includes(directTaskId)) {
          atWork.add(directTaskId);
          matchedDirectly = true;
        }
        for (const taskId of taskIdsByChildSessionId.get(childId) ?? []) {
          atWork.add(taskId);
          matchedDirectly = true;
        }
        if (swarmMember !== undefined && matchedDirectly) continue;
        if (childMessages === undefined) {
          try {
            childMessages = await readInbox(profileRoot, childId);
          } catch {
            continue;
          }
        }
        for (const message of childMessages) {
          const launch = detachedLaunchCall(message, input.rootSessionId);
          if (launch !== undefined && input.toolCallIds.includes(launch.id)) {
            atWork.add(launch.id);
          }
        }
      }
      return [...atWork];
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  },
);

/**
 * `invoke_subagent` children of the session still at work, keyed by their launching tool call id.
 * Children outlive T3's process and the run that launched them; agy resumes them after a restart
 * and wakes them on `send_message`, so a later run adopts them from these records.
 */
export const readAntigravityDetachedChildrenAtWork = Effect.fn(
  "readAntigravityDetachedChildrenAtWork",
)(function* (input: { readonly profileDirectory: string; readonly rootSessionId: string }) {
  if (!NATIVE_ID.test(input.rootSessionId)) return [];
  const read = async () => {
    const children: Array<{
      readonly nativeTaskId: string;
      readonly childSessionId: string;
      readonly title: string;
      readonly prompt: string;
    }> = [];
    const profileRoot = await antigravityProfileRoot(input.profileDirectory);
    if (profileRoot === undefined) return children;
    const childIds = await listDetachedChildIds(profileRoot, input.rootSessionId);
    if (childIds === undefined || childIds.length === 0) return children;
    let reported: ReadonlyMap<string | undefined, number> | undefined;
    for (const childId of childIds) {
      const record = await readDetachedSubagent(profileRoot, input.rootSessionId, childId);
      if (record === undefined || record.state === "SUBAGENT_STATE_KILLED") continue;
      reported ??= await readLastReportTimes(profileRoot, input.rootSessionId);
      const childInbox = await readInbox(profileRoot, childId).catch(() => undefined);
      if (childInbox === undefined) continue;
      if (!instructedSinceReport(reported, childId, childInbox, input.rootSessionId)) continue;
      const launchMessage = childInbox.find(
        (message) => detachedLaunchCall(message, input.rootSessionId)?.name === "invoke_subagent",
      );
      const call = launchMessage?.sourceMetadata?.tool?.toolCall;
      if (launchMessage === undefined || call === undefined) continue;
      const args =
        call.argumentsJson === undefined
          ? undefined
          : Option.getOrUndefined(decodeArgument(call.argumentsJson));
      const launches = antigravitySubagentLaunches(args) ?? [
        {
          role: record.subagentDescriptor?.role ?? ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
          prompt: launchMessage.content ?? "",
        },
      ];
      children.push({
        nativeTaskId: call.id,
        childSessionId: childId,
        ...describeAntigravitySubagentLaunches(launches),
      });
    }
    return children;
  };
  return yield* Effect.tryPromise({
    try: read,
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  }).pipe(Effect.orElseSucceed(() => []));
});
