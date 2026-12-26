import {
  CommandId,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
  monitorHoldsWakeCompletion,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as MasterAssistantService from "../workspace/MasterAssistantService.ts";
import * as MasterMemoryService from "../workspace/MasterMemoryService.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { makeMasterAutoDreamCoordinator } from "./MasterAutoDreamCoordinator.ts";
import { isThreadSettled, makeMasterThreadReconciler } from "./MasterThreadReconciler.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const MAX_EXCERPT_CHARS = 1_600;
const MAX_SUMMARY_CHARS = 180;
const BACKGROUND_WAKE_SOURCE_KINDS = new Set(["background_task", "command", "monitor"]);
const CONTINUATION_NOTIFICATION_SOURCE_KINDS = new Set([
  "background_task",
  "command",
  "monitor",
  "subagent",
  "delegated_task",
]);

interface DeferredTrackedCompletion {
  readonly run: OrchestrationV2Run;
  readonly targetMasterThreadId: ThreadId | null;
}

type CompletionHoldState =
  | { readonly state: "ready" }
  | {
      readonly state: "held";
      readonly awaitRestartContinuation?: OrchestrationV2Run;
      readonly awaitContinuation?: true;
    }
  | { readonly state: "superseded" }
  | { readonly state: "suppressed_stop" };

function isActiveOrWaitingRunStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "preparing" || status === "starting" || status === "running" || status === "waiting"
  );
}

function isAutomaticWakeMessage(
  message: OrchestrationV2ConversationMessage | null | undefined,
): boolean {
  if (message == null) return false;
  if (message.delegatedCompletion !== undefined) return true;
  if (message.notification === undefined) return false;
  if (message.notification.sourceRunId !== undefined) return true;
  return CONTINUATION_NOTIFICATION_SOURCE_KINDS.has(message.notification.source.kind);
}

function isContinuationRun(
  run: OrchestrationV2Run,
  userMessage: OrchestrationV2ConversationMessage | null | undefined,
): boolean {
  return (
    run.restartContinuationOfRunId !== undefined ||
    run.usageLimitContinuationOfRunId !== undefined ||
    isAutomaticWakeMessage(userMessage)
  );
}

function hasRunStopRequest(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  runId: RunId,
): boolean {
  return turnItems.some(
    (item) =>
      item.runId === runId && item.type === "run_interrupt_request" && item.status !== "cancelled",
  );
}

function hasUnreadAutomaticSteer(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  runId: RunId,
): boolean {
  return turnItems.some(
    (item) =>
      item.runId === runId &&
      item.type === "user_message" &&
      item.status === "pending" &&
      (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer") &&
      item.createdBy !== "user",
  );
}

function isMonitorProgressWakeRun(
  run: OrchestrationV2Run,
  userMessage: OrchestrationV2ConversationMessage | null,
  runUserMessages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): boolean {
  return (
    userMessage?.delegatedCompletion === undefined &&
    userMessage?.notification?.outcome === "updated" &&
    BACKGROUND_WAKE_SOURCE_KINDS.has(userMessage.notification.source.kind) &&
    !runUserMessages.some((message) => message.runId === run.id && message.createdBy === "user")
  );
}

function classifyLaterContinuationRuns(
  anchorRun: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
  userMessagesById: ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>,
): "held" | "superseded" | "none" {
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const waveRunIds = new Set<RunId>([anchorRun.id]);
  for (
    let ancestor = anchorRun.restartContinuationOfRunId ?? anchorRun.usageLimitContinuationOfRunId;
    ancestor !== undefined && !waveRunIds.has(ancestor);
  ) {
    waveRunIds.add(ancestor);
    const parent = runsById.get(ancestor);
    ancestor = parent?.restartContinuationOfRunId ?? parent?.usageLimitContinuationOfRunId;
  }

  let hasActiveContinuation = false;
  let hasTerminalContinuation = false;
  const laterRuns = runs
    .filter((run) => run.status !== "rolled_back" && run.ordinal > anchorRun.ordinal)
    .toSorted((left, right) => left.ordinal - right.ordinal);

  for (const run of laterRuns) {
    const message = userMessagesById.get(run.userMessageId);
    const continuesWave =
      (run.restartContinuationOfRunId !== undefined &&
        waveRunIds.has(run.restartContinuationOfRunId)) ||
      (run.usageLimitContinuationOfRunId !== undefined &&
        waveRunIds.has(run.usageLimitContinuationOfRunId)) ||
      (message?.delegatedCompletion !== undefined &&
        waveRunIds.has(message.delegatedCompletion.parentRunId)) ||
      (message?.notification !== undefined &&
        (message.notification.sourceRunId !== undefined
          ? waveRunIds.has(message.notification.sourceRunId)
          : CONTINUATION_NOTIFICATION_SOURCE_KINDS.has(message.notification.source.kind)));
    if (!continuesWave) continue;

    waveRunIds.add(run.id);
    if (
      isActiveOrWaitingRunStatus(run.status) ||
      (run.status === "queued" && run.queueHeld !== true)
    ) {
      hasActiveContinuation = true;
    } else if (
      run.status === "completed" ||
      run.status === "failed" ||
      ((run.status === "interrupted" || run.status === "cancelled") && run.startedAt !== null)
    ) {
      hasTerminalContinuation = true;
    }
  }

  if (hasActiveContinuation) return "held";
  if (hasTerminalContinuation) return "superseded";
  return "none";
}

function truncateText(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const normalized = text.trim();
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false };
  }
  return {
    text: `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`,
    truncated: true,
  };
}

function latestAssistantMessage(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  runId: string,
): { readonly id: MessageId; readonly text: string } | null {
  // Never fall back to a previous run's reply; a failed or silent turn must report no text.
  const forRun = messages.findLast(
    (message) =>
      message.role === "assistant" && message.runId === runId && message.text.trim().length > 0,
  );
  return forRun === undefined ? null : { id: forRun.id, text: forRun.text };
}

function describeRuntimeRequest(
  request: OrchestrationV2RuntimeRequest,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): { readonly label: string; readonly body: string | null } {
  const matchingItem = turnItems.find(
    (item) =>
      (item.type === "user_input_request" || item.type === "approval_request") &&
      item.requestId === request.id,
  );
  if (matchingItem?.type === "user_input_request") {
    const questions = matchingItem.questions
      .map((question) => {
        const heading = question.header.trim();
        const prompt = question.question.trim();
        return heading.length > 0 && heading !== prompt ? `${heading}: ${prompt}` : prompt;
      })
      .filter((line) => line.length > 0);
    return {
      label: "needs input",
      body: questions.length > 0 ? questions.join("\n") : null,
    };
  }
  if (matchingItem?.type === "approval_request") {
    return {
      label: `needs approval (${matchingItem.requestKind})`,
      body: matchingItem.prompt?.trim() ? matchingItem.prompt.trim() : null,
    };
  }
  if (request.kind === "user_input") {
    return { label: "needs input", body: null };
  }
  return { label: `needs attention (${request.kind})`, body: null };
}

export interface MasterAssistantRuntimeService {
  readonly reconcile: Effect.Effect<void>;
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly drain: Effect.Effect<void>;
}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const masterAssistant = Option.getOrUndefined(
    yield* Effect.serviceOption(MasterAssistantService.MasterAssistantService),
  );
  const masterMemory = Option.getOrUndefined(
    yield* Effect.serviceOption(MasterMemoryService.MasterMemoryService),
  );
  const serverSettings = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  );
  const environment = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity),
  );
  const projectStore = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectStore.ProjectStoreV2),
  );
  const gitDriver = Option.getOrUndefined(yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver));
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const workFibers = yield* FiberSet.make<void>();
  const continuationWatchers = yield* FiberSet.make<void>();
  const threadLocks = yield* KeyedLock.make<ThreadId>();
  const deferredByThread = new Map<ThreadId, DeferredTrackedCompletion>();
  const inFlightTerminalByThread = new Map<ThreadId, number>();
  const deliveredEventKeys = new Set<string>();
  const watchingContinuations = new Set<RunId>();
  const watchingThreadContinuations = new Set<ThreadId>();

  const hasPendingDeferredOrTerminal = (threadId: ThreadId) =>
    deferredByThread.has(threadId) || (inFlightTerminalByThread.get(threadId) ?? 0) > 0;

  const scheduleThreadWork = <E>(threadId: ThreadId, effect: Effect.Effect<void, E>) =>
    FiberSet.run(workFibers, threadLocks.withLock(threadId, effect), {
      startImmediately: true,
    }).pipe(Effect.asVoid);

  const readMessagesById = (threadId: ThreadId, messageIds: ReadonlyArray<MessageId>) => {
    const uniqueIds = [...new Set(messageIds)];
    if (uniqueIds.length === 0) {
      return Effect.succeed(new Map<MessageId, OrchestrationV2ConversationMessage>());
    }
    return projections
      .getThreadRecords(threadId, ["messages"], {
        messageIds: uniqueIds,
        turnItemTypes: [],
      })
      .pipe(
        Effect.map(
          (records) =>
            new Map(
              records.messages
                .filter((message) => uniqueIds.includes(message.id))
                .map((message) => [message.id, message] as const),
            ),
        ),
        Effect.orElseSucceed(() => new Map<MessageId, OrchestrationV2ConversationMessage>()),
      );
  };

  const resolveContinuationOriginMasterThread = Effect.fn(
    "MasterAssistantRuntime.resolveContinuationOriginMasterThread",
  )(function* (input: {
    readonly masterProjectId: ProjectId;
    readonly threadId: ThreadId;
    readonly run: OrchestrationV2Run;
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly userMessage: OrchestrationV2ConversationMessage | null;
  }) {
    if (!isContinuationRun(input.run, input.userMessage)) {
      return { tracked: false as const, targetMasterThreadId: null as ThreadId | null };
    }
    const candidateRuns = input.runs.filter(
      (candidate) => candidate.status !== "rolled_back" && candidate.ordinal < input.run.ordinal,
    );
    const messagesById = yield* readMessagesById(
      input.threadId,
      candidateRuns.map((candidate) => candidate.userMessageId),
    );
    if (input.userMessage !== null) {
      messagesById.set(input.userMessage.id, input.userMessage);
    }
    const runsById = new Map(input.runs.map((candidate) => [candidate.id, candidate]));
    const visited = new Set<RunId>([input.run.id]);
    let currentRun: OrchestrationV2Run | undefined = input.run;
    let currentMessage: OrchestrationV2ConversationMessage | null | undefined = input.userMessage;

    while (currentRun !== undefined) {
      const explicitParentRunId: RunId | undefined =
        currentRun.restartContinuationOfRunId ??
        currentRun.usageLimitContinuationOfRunId ??
        currentMessage?.delegatedCompletion?.parentRunId ??
        currentMessage?.notification?.sourceRunId;
      let nextRun: OrchestrationV2Run | undefined;
      if (explicitParentRunId !== undefined) {
        nextRun = runsById.get(explicitParentRunId);
      } else if (isAutomaticWakeMessage(currentMessage)) {
        nextRun = candidateRuns
          .filter((candidate) => candidate.ordinal < currentRun!.ordinal)
          .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      }
      if (nextRun === undefined || visited.has(nextRun.id)) break;
      visited.add(nextRun.id);
      const nextMessage = messagesById.get(nextRun.userMessageId) ?? null;
      if (
        nextMessage?.senderThreadId !== undefined &&
        (yield* isListedMasterThread(input.masterProjectId, nextMessage.senderThreadId))
      ) {
        return { tracked: true as const, targetMasterThreadId: nextMessage.senderThreadId };
      }
      currentRun = nextRun;
      currentMessage = nextMessage;
      if (!isContinuationRun(currentRun, currentMessage)) break;
    }

    const deferred = deferredByThread.get(input.threadId);
    if (deferred !== undefined) {
      return { tracked: true as const, targetMasterThreadId: deferred.targetMasterThreadId };
    }
    return { tracked: false as const, targetMasterThreadId: null as ThreadId | null };
  });

  const resolveMasterProjectId = Effect.fn("MasterAssistantRuntime.resolveMasterProjectId")(
    function* () {
      if (masterAssistant === undefined) return null;
      return Option.getOrNull(
        yield* masterAssistant.getMasterProjectId.pipe(
          Effect.orElseSucceed(() => Option.none<ProjectId>()),
        ),
      );
    },
  );

  const { isListedMasterThread, resolveFeedbackMasterThread, reconcile } =
    makeMasterThreadReconciler({
      projections,
      masterAssistant,
      resolveMasterProjectId,
    });

  const { handleMasterProjectRunTerminal } = makeMasterAutoDreamCoordinator({
    orchestrator,
    projections,
    masterAssistant,
    masterMemory,
    serverSettings,
  });

  const formatTargetLink = Effect.fn("MasterAssistantRuntime.formatTargetLink")(function* (
    threadId: ThreadId,
    title: string,
  ) {
    const cleanTitle = title.trim() || threadId;
    if (environment === undefined) return cleanTitle;
    const environmentId = yield* environment.getEnvironmentId;
    return formatThreadLink({ environmentId, threadId }, cleanTitle);
  });

  const deliverFeedbackToMaster = Effect.fn("MasterAssistantRuntime.deliverFeedbackToMaster")(
    function* (input: {
      readonly sourceThreadId: ThreadId;
      readonly preferredMasterThreadId?: ThreadId | null;
      readonly eventKey: string;
      readonly outcome: "completed" | "failed" | "updated";
      readonly summary: string;
      readonly text: string;
      readonly detail?: string;
    }) {
      const masterProjectId = yield* resolveMasterProjectId();
      if (masterProjectId === null) return;
      const masterThread = yield* resolveFeedbackMasterThread(
        masterProjectId,
        input.preferredMasterThreadId,
      );
      if (masterThread === null || masterThread.id === input.sourceThreadId) return;

      const summary = truncateText(input.summary, MAX_SUMMARY_CHARS).text || "Master thread update";
      const commandId = CommandId.make(`command:master-feedback:${input.eventKey}`);
      const messageId = MessageId.make(`message:master-feedback:${input.eventKey}`);

      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId: masterThread.id,
          messageId,
          text: input.text,
          notification: {
            source: { kind: "master_thread", childThreadId: input.sourceThreadId },
            outcome: input.outcome,
            summary,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Failed to deliver Master thread feedback", {
                sourceThreadId: input.sourceThreadId,
                masterThreadId: masterThread.id,
                eventKey: input.eventKey,
                cause: Cause.pretty(cause),
              }),
          ),
        );
    },
  );

  const loadTrackedThread = Effect.fn("MasterAssistantRuntime.loadTrackedThread")(function* (
    threadId: ThreadId,
    options: {
      readonly runId?: RunId | null;
      readonly run?: OrchestrationV2Run | null;
      readonly extraRun?: OrchestrationV2Run | null;
      readonly userMessageId?: MessageId | null;
      readonly includeTurnItems?: boolean;
      readonly includeCompletionContext?: boolean;
    } = {},
  ) {
    const masterProjectId = yield* resolveMasterProjectId();
    if (masterProjectId === null) return null;

    const fields = options.includeCompletionContext
      ? ([
          "messages",
          "runs",
          "attempts",
          "runtimeRequests",
          "turnItems",
          "providerThreads",
          "subagents",
        ] as const)
      : options.includeTurnItems
        ? (["messages", "runs", "attempts", "runtimeRequests", "turnItems"] as const)
        : (["messages", "runs", "attempts", "runtimeRequests"] as const);

    const projection = yield* projections
      .getThreadRecords(threadId, fields, {
        messageRoles: ["assistant"],
        ...(options.runId ? { messageRunIds: [options.runId] } : { recentMessageLimit: 4 }),
        turnItemTypes:
          options.includeTurnItems || options.includeCompletionContext
            ? ["proposed_plan", "user_input_request", "approval_request", "run_interrupt_request"]
            : [],
        ...(options.includeTurnItems && options.runId ? { turnItemRunIds: [options.runId] } : {}),
        ...(options.includeCompletionContext
          ? { providerThreadsWithPendingBackgroundTasksOnly: true as const }
          : {}),
      })
      .pipe(Effect.option);
    if (Option.isNone(projection)) return null;

    const thread = projection.value.thread;
    if (
      thread.projectId === masterProjectId ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      isThreadSettled(thread) ||
      !isListedThreadLineage(thread.lineage)
    ) {
      return null;
    }

    const projectionRuns = projection.value.runs ?? [];
    const mergedRuns =
      options.run != null && !projectionRuns.some((candidate) => candidate.id === options.run!.id)
        ? [...projectionRuns, options.run]
        : projectionRuns;
    const runs =
      options.extraRun == null
        ? mergedRuns
        : mergedRuns.some((candidate) => candidate.id === options.extraRun!.id)
          ? mergedRuns.map((candidate) =>
              candidate.id === options.extraRun!.id ? options.extraRun! : candidate,
            )
          : [...mergedRuns, options.extraRun];
    const matchingRun =
      options.runId != null
        ? runs.find((run) => run.id === options.runId)
        : (options.run ?? undefined);
    const effectiveUserMessageId = options.userMessageId ?? matchingRun?.userMessageId ?? null;
    const userMessage =
      effectiveUserMessageId === null
        ? null
        : ((yield* readMessagesById(threadId, [effectiveUserMessageId])).get(
            effectiveUserMessageId,
          ) ?? null);

    let targetMasterThreadId: ThreadId | null = thread.launchedByMasterThreadId ?? null;
    let isMasterTracked =
      thread.launchedByMaster === true || thread.launchedByMasterThreadId !== undefined;
    if (
      userMessage?.senderThreadId !== undefined &&
      (yield* isListedMasterThread(masterProjectId, userMessage.senderThreadId))
    ) {
      isMasterTracked = true;
      targetMasterThreadId = userMessage.senderThreadId;
    } else if (!isMasterTracked && matchingRun !== undefined) {
      const origin = yield* resolveContinuationOriginMasterThread({
        masterProjectId,
        threadId,
        run: matchingRun,
        runs,
        userMessage,
      });
      if (origin.tracked) {
        isMasterTracked = true;
        targetMasterThreadId = origin.targetMasterThreadId;
      }
    }
    if (!isMasterTracked) return null;

    const providerThreads =
      "providerThreads" in projection.value ? (projection.value.providerThreads ?? []) : [];
    const subagents = "subagents" in projection.value ? (projection.value.subagents ?? []) : [];
    const turnItems = "turnItems" in projection.value ? (projection.value.turnItems ?? []) : [];

    return {
      ...projection.value,
      runs,
      turnItems,
      providerThreads,
      subagents,
      matchingRun,
      userMessage,
      targetMasterThreadId,
    };
  });

  const evaluateCompletionHold = Effect.fn("MasterAssistantRuntime.evaluateCompletionHold")(
    function* (input: {
      readonly thread: NonNullable<Effect.Success<ReturnType<typeof loadTrackedThread>>>;
      readonly run: OrchestrationV2Run;
    }): Effect.fn.Return<CompletionHoldState> {
      const { thread, runs, turnItems, providerThreads, subagents, userMessage } = input.thread;
      const targetRun = input.run;

      if (hasRunStopRequest(turnItems, targetRun.id)) {
        return { state: "suppressed_stop" };
      }

      const laterRuns = runs.filter(
        (candidate) => candidate.status !== "rolled_back" && candidate.ordinal > targetRun.ordinal,
      );
      if (laterRuns.length > 0) {
        const laterMessagesById = yield* readMessagesById(
          thread.id,
          laterRuns.map((candidate) => candidate.userMessageId),
        );
        const continuationState = classifyLaterContinuationRuns(targetRun, runs, laterMessagesById);
        if (continuationState === "held") return { state: "held" };
        if (continuationState === "superseded") return { state: "superseded" };
      }

      if (continuationRequests?.hasPendingForThread?.(thread.id) === true) {
        return { state: "held", awaitContinuation: true };
      }

      if (subagents.some(subagentHoldsCompletion)) {
        return { state: "held" };
      }

      const activeWorkItems = yield* projections
        .getThreadRecords(thread.id, ["turnItems"], {
          turnItemTypes: ["command_execution", "dynamic_tool", "subagent", "user_message"],
          turnItemStatuses: ["pending", "running", "waiting"],
          messageRoles: [],
        })
        .pipe(
          Effect.map((records) => records.turnItems ?? []),
          Effect.orElseSucceed(() => [] as ReadonlyArray<OrchestrationV2TurnItem>),
        );

      if (hasUnreadAutomaticSteer(activeWorkItems, targetRun.id)) {
        return { state: "held" };
      }

      const pendingBackgroundTasks = derivePendingBackgroundWork({
        latestRun: targetRun,
        providerThreads,
        turnItems: activeWorkItems,
        activeProviderThreadId: thread.activeProviderThreadId,
        hasActiveRun: false,
        runs,
        pullRequests: thread.pullRequests,
      });
      if (backgroundWorkHoldsCompletion(pendingBackgroundTasks)) {
        return { state: "held" };
      }

      if (
        userMessage?.notification?.outcome === "updated" &&
        BACKGROUND_WAKE_SOURCE_KINDS.has(userMessage.notification.source.kind)
      ) {
        const runUserMessages = yield* projections
          .getThreadRecords(thread.id, ["messages"], {
            messageRoles: ["user"],
            messageRunIds: [targetRun.id],
            turnItemTypes: [],
          })
          .pipe(
            Effect.map((records) => records.messages),
            Effect.orElseSucceed(() => [] as ReadonlyArray<OrchestrationV2ConversationMessage>),
          );
        const isProgressWake = isMonitorProgressWakeRun(targetRun, userMessage, runUserMessages);
        if (
          monitorHoldsWakeCompletion({
            latestRunBackgroundWake: isProgressWake,
            pendingBackgroundTasks,
          })
        ) {
          return { state: "held" };
        }
      }

      if (yield* orchestrator.restartContinuationPending(targetRun)) {
        return { state: "held", awaitRestartContinuation: targetRun };
      }

      return { state: "ready" };
    },
  );

  const deliverRunFeedback = Effect.fn("MasterAssistantRuntime.deliverRunFeedback")(
    function* (input: {
      readonly loaded: NonNullable<Effect.Success<ReturnType<typeof loadTrackedThread>>>;
      readonly run: OrchestrationV2Run;
      readonly status: "completed" | "failed";
    }) {
      const { loaded, run, status } = input;
      const { thread, messages, attempts, runtimeRequests, turnItems, userMessage } = loaded;
      const eventKey = `run:${status}:${thread.id}:${run.id}`;
      if (deliveredEventKeys.has(eventKey)) return;
      deliveredEventKeys.add(eventKey);
      if (deliveredEventKeys.size > 512) {
        const oldest = deliveredEventKeys.values().next().value;
        if (oldest !== undefined) deliveredEventKeys.delete(oldest);
      }

      const isMaintenanceTurn =
        userMessage !== null &&
        (userMessage.idleCompaction !== undefined || isSlashCommandMessage(userMessage));
      const activeAttempt =
        run.activeAttemptId === null
          ? undefined
          : attempts.find((attempt) => attempt.id === run.activeAttemptId);
      const interactionMode =
        activeAttempt?.startedModes?.interactionMode ?? thread.interactionMode;
      const isPlanOnlyTurn =
        interactionMode === "plan" ||
        turnItems.some((item) => item.runId === run.id && item.type === "proposed_plan");
      const hasPendingRequests = runtimeRequests.some((req) => req.status === "pending");

      // Count only real closed-loop completions; exclude maintenance turns (/compact), plan proposals, and pending-request turns.
      if (
        status === "completed" &&
        !isMaintenanceTurn &&
        !isPlanOnlyTurn &&
        !hasPendingRequests &&
        masterAssistant !== undefined &&
        masterMemory !== undefined
      ) {
        const masterRoot = yield* masterAssistant.masterRoot.pipe(
          Effect.orElseSucceed(() => null as string | null),
        );
        if (masterRoot !== null) {
          yield* masterMemory.recordDreamSignal(masterRoot, thread.id);
        }
      }

      const link = yield* formatTargetLink(thread.id, thread.title);
      const lastMessage = latestAssistantMessage(messages, run.id);
      const rawLastMessage = lastMessage?.text ?? null;
      const shell =
        status === "failed"
          ? yield* projections.getThreadShell(thread.id).pipe(Effect.orElseSucceed(() => null))
          : null;
      const failureMessage = shell?.lastError ?? null;

      const header =
        status === "completed"
          ? `Tracked thread completed: ${link}`
          : `Tracked thread failed: ${link}`;
      const activeWorkspace = thread.activeWorkspace ?? null;
      const projectRoot =
        activeWorkspace !== null || thread.worktreePath !== null || projectStore === undefined
          ? null
          : Option.getOrNull(
              yield* projectStore.get(thread.projectId).pipe(
                Effect.map(Option.map((project) => project.workspaceRoot)),
                Effect.orElseSucceed(() => Option.none<string>()),
              ),
            );
      const effectiveCwd = activeWorkspace?.path ?? thread.worktreePath ?? projectRoot;
      const effectiveBranch =
        activeWorkspace !== null
          ? gitDriver !== undefined && effectiveCwd !== null
            ? yield* gitDriver.readCurrentBranch(effectiveCwd).pipe(
                Effect.timeoutOption(Duration.seconds(2)),
                Effect.map(Option.getOrNull),
                Effect.orElseSucceed(() => null),
              )
            : null
          : thread.branch;
      const headSha =
        gitDriver !== undefined && effectiveCwd !== null
          ? yield* gitDriver.resolveCommit({ cwd: effectiveCwd, revision: "HEAD" }).pipe(
              Effect.map((resolved) => resolved.commitSha),
              Effect.timeoutOption(Duration.seconds(2)),
              Effect.map(Option.getOrNull),
              Effect.orElseSucceed(() => null),
            )
          : null;
      const workspaceParts: Array<string> = [`projectId=${thread.projectId}`];
      if (activeWorkspace !== null) {
        workspaceParts.push(`activeWorkspace=${activeWorkspace.name} (${activeWorkspace.path})`);
      }
      if (thread.worktreePath !== null) {
        workspaceParts.push(`worktreePath=${thread.worktreePath}`);
      }
      if (effectiveBranch !== null) {
        workspaceParts.push(`branch=${effectiveBranch}`);
      }
      if (headSha !== null) {
        workspaceParts.push(`headSha=${headSha}`);
      }
      if (lastMessage !== null) {
        workspaceParts.push(`messageId=${lastMessage.id}`);
      }
      const lines: Array<string> = [header, `Workspace: ${workspaceParts.join(" | ")}`];
      if (failureMessage) {
        lines.push(`Error: ${truncateText(failureMessage, 400).text}`);
      }
      if (rawLastMessage !== null) {
        const excerpt = truncateText(rawLastMessage, MAX_EXCERPT_CHARS);
        lines.push("", "Last message:", excerpt.text);
        if (excerpt.truncated) {
          lines.push("", "(Truncated. Call `t3_thread_read` for the full transcript.)");
        }
      } else if (status === "completed") {
        lines.push("", "(No assistant text recorded. Call `t3_thread_read` if you need details.)");
      }

      const body = lines.join("\n");
      yield* deliverFeedbackToMaster({
        sourceThreadId: thread.id,
        preferredMasterThreadId: loaded.targetMasterThreadId,
        eventKey,
        outcome: status === "completed" ? "completed" : "failed",
        summary: `${thread.title} ${status === "completed" ? "completed" : "failed"}`,
        text: body,
        detail: body,
      });
    },
  );

  const scheduleRecheckDeferred = (threadId: ThreadId) =>
    scheduleThreadWork(
      threadId,
      Effect.suspend(() => recheckDeferred(threadId)).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("Master feedback deferred recheck failed", {
              threadId,
              cause: Cause.pretty(cause),
            }),
        ),
      ),
    );

  const watchRestartContinuation = (threadId: ThreadId, run: OrchestrationV2Run) => {
    if (watchingContinuations.has(run.id)) {
      return Effect.void;
    }
    watchingContinuations.add(run.id);
    return orchestrator.awaitRestartContinuation(run).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          watchingContinuations.delete(run.id);
        }),
      ),
      Effect.andThen(scheduleRecheckDeferred(threadId)),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        () => Effect.void,
      ),
      FiberSet.run(continuationWatchers),
      Effect.asVoid,
    );
  };

  const watchPendingContinuation = (threadId: ThreadId) => {
    const awaitIdle = continuationRequests?.awaitIdleForThread;
    if (awaitIdle === undefined || watchingThreadContinuations.has(threadId)) {
      return Effect.void;
    }
    watchingThreadContinuations.add(threadId);
    return awaitIdle(threadId).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          watchingThreadContinuations.delete(threadId);
        }),
      ),
      Effect.andThen(scheduleRecheckDeferred(threadId)),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        () => Effect.void,
      ),
      FiberSet.run(continuationWatchers),
      Effect.asVoid,
    );
  };

  const recheckDeferred: (
    threadId: ThreadId,
    updatedRun?: OrchestrationV2Run,
  ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.fn(
    "MasterAssistantRuntime.recheckDeferred",
  )(function* (threadId: ThreadId, updatedRun?: OrchestrationV2Run) {
    const deferred = deferredByThread.get(threadId);
    if (deferred === undefined) return;

    const loaded = yield* loadTrackedThread(threadId, {
      runId: deferred.run.id,
      run: deferred.run,
      ...(updatedRun === undefined ? {} : { extraRun: updatedRun }),
      userMessageId: deferred.run.userMessageId,
      includeTurnItems: true,
      includeCompletionContext: true,
    });
    if (loaded === null) {
      deferredByThread.delete(threadId);
      return;
    }

    const anchorRun = loaded.matchingRun ?? deferred.run;
    if (anchorRun.status !== "completed") {
      deferredByThread.delete(threadId);
      return;
    }

    const hold = yield* evaluateCompletionHold({ thread: loaded, run: anchorRun });
    if (hold.state === "held") {
      if (hold.awaitRestartContinuation !== undefined) {
        yield* watchRestartContinuation(threadId, hold.awaitRestartContinuation);
      }
      if (hold.awaitContinuation === true) {
        yield* watchPendingContinuation(threadId);
      }
      return;
    }
    deferredByThread.delete(threadId);
    if (hold.state !== "ready") return;

    yield* deliverRunFeedback({ loaded, run: anchorRun, status: "completed" });
  });

  const handleRunTerminal = Effect.fn("MasterAssistantRuntime.handleRunTerminal")(function* (
    event: Extract<OrchestrationV2DomainEvent, { readonly type: "run.updated" }>,
  ) {
    const status = event.payload.status;
    if (
      status !== "completed" &&
      status !== "failed" &&
      status !== "cancelled" &&
      status !== "interrupted"
    ) {
      return;
    }

    const masterProjectId = yield* resolveMasterProjectId();
    if (masterProjectId !== null) {
      const handledMasterOwnRun = yield* handleMasterProjectRunTerminal(masterProjectId, event);
      if (handledMasterOwnRun) return;
    }

    if (status === "cancelled" || status === "interrupted") {
      const existing = deferredByThread.get(event.threadId);
      if (existing === undefined) return;
      if (event.payload.id === existing.run.id) {
        if (yield* orchestrator.restartContinuationPending(event.payload)) {
          yield* watchRestartContinuation(event.threadId, event.payload);
        } else {
          deferredByThread.delete(event.threadId);
        }
        return;
      }
      if (event.payload.ordinal > existing.run.ordinal) {
        if (yield* orchestrator.restartContinuationPending(event.payload)) {
          yield* watchRestartContinuation(event.threadId, event.payload);
          return;
        }
        yield* recheckDeferred(event.threadId, event.payload);
      }
      return;
    }

    const projection = yield* loadTrackedThread(event.threadId, {
      runId: event.payload.id,
      run: event.payload,
      userMessageId: event.payload.userMessageId,
      includeTurnItems: true,
      includeCompletionContext: status === "completed",
    });
    if (projection === null) return;

    const { userMessage } = projection;
    const isMaintenanceTurn =
      userMessage !== null &&
      (userMessage.idleCompaction !== undefined || isSlashCommandMessage(userMessage));
    if (isMaintenanceTurn && status === "completed") {
      return;
    }

    if (status === "completed") {
      const hold = yield* evaluateCompletionHold({ thread: projection, run: event.payload });
      const existing = deferredByThread.get(event.threadId);
      if (hold.state === "held") {
        if (existing === undefined || event.payload.ordinal >= existing.run.ordinal) {
          deferredByThread.set(event.threadId, {
            run: event.payload,
            targetMasterThreadId: projection.targetMasterThreadId,
          });
        }
        if (hold.awaitRestartContinuation !== undefined) {
          yield* watchRestartContinuation(event.threadId, hold.awaitRestartContinuation);
        }
        if (hold.awaitContinuation === true) {
          yield* watchPendingContinuation(event.threadId);
        }
        return;
      }
      if (existing !== undefined && event.payload.ordinal >= existing.run.ordinal) {
        deferredByThread.delete(event.threadId);
      }
      if (hold.state !== "ready") return;
    } else {
      const existing = deferredByThread.get(event.threadId);
      if (existing !== undefined && event.payload.ordinal >= existing.run.ordinal) {
        deferredByThread.delete(event.threadId);
      }
    }

    yield* deliverRunFeedback({ loaded: projection, run: event.payload, status });
  });

  const handleRuntimeRequestPending = Effect.fn(
    "MasterAssistantRuntime.handleRuntimeRequestPending",
  )(function* (
    event: Extract<OrchestrationV2DomainEvent, { readonly type: "runtime-request.updated" }>,
  ) {
    if (event.payload.status !== "pending") return;
    const projection = yield* loadTrackedThread(event.threadId, {
      runId: event.runId ?? null,
      includeTurnItems: true,
    });
    if (projection === null) return;

    const { thread, turnItems } = projection;
    const link = yield* formatTargetLink(thread.id, thread.title);
    const requestInfo = describeRuntimeRequest(event.payload, turnItems);
    const lines: Array<string> = [`Tracked thread ${requestInfo.label}: ${link}`];
    if (requestInfo.body !== null) {
      const excerpt = truncateText(requestInfo.body, MAX_EXCERPT_CHARS);
      lines.push("", excerpt.text);
    }
    if (event.payload.kind !== "user_input") {
      lines.push(
        "",
        "Escalate approvals, secrets, or sensitive requests to the user with the thread link rather than approving autonomously.",
      );
    }
    const body = lines.join("\n");
    yield* deliverFeedbackToMaster({
      sourceThreadId: thread.id,
      preferredMasterThreadId: projection.targetMasterThreadId,
      eventKey: `request:${thread.id}:${event.payload.id}`,
      outcome: "updated",
      summary: `${thread.title} ${requestInfo.label}`,
      text: body,
      detail: body,
    });
  });

  const processEvent = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "run.updated":
        if (
          event.payload.status !== "completed" &&
          event.payload.status !== "failed" &&
          event.payload.status !== "cancelled" &&
          event.payload.status !== "interrupted"
        ) {
          return Effect.void;
        }
        inFlightTerminalByThread.set(
          event.threadId,
          (inFlightTerminalByThread.get(event.threadId) ?? 0) + 1,
        );
        return scheduleThreadWork(
          event.threadId,
          handleRunTerminal(event).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                const remaining = (inFlightTerminalByThread.get(event.threadId) ?? 1) - 1;
                if (remaining <= 0) {
                  inFlightTerminalByThread.delete(event.threadId);
                } else {
                  inFlightTerminalByThread.set(event.threadId, remaining);
                }
              }),
            ),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("Master feedback run handler failed", {
                  threadId: event.threadId,
                  cause: Cause.pretty(cause),
                }),
            ),
          ),
        );
      case "runtime-request.updated":
        if (event.payload.status !== "pending") return Effect.void;
        return scheduleThreadWork(
          event.threadId,
          handleRuntimeRequestPending(event).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("Master feedback request handler failed", {
                  threadId: event.threadId,
                  cause: Cause.pretty(cause),
                }),
            ),
          ),
        );
      case "provider-thread.updated":
        if (
          !hasPendingDeferredOrTerminal(event.threadId) ||
          backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? [])
        ) {
          return Effect.void;
        }
        return scheduleRecheckDeferred(event.threadId);
      case "subagent.updated":
        if (
          !hasPendingDeferredOrTerminal(event.threadId) ||
          subagentHoldsCompletion(event.payload)
        ) {
          return Effect.void;
        }
        return scheduleRecheckDeferred(event.threadId);
      case "turn-item.updated":
        if (
          !hasPendingDeferredOrTerminal(event.threadId) ||
          (!turnItemUpdateCanEndBackgroundWork(event.payload) &&
            event.payload.type !== "run_interrupt_request")
        ) {
          return Effect.void;
        }
        return scheduleRecheckDeferred(event.threadId);
      case "run.background-work-cancelled":
      case "provider-session.detached":
      case "thread.pull-request-synced":
      case "thread.pull-request-link-updated":
        if (!hasPendingDeferredOrTerminal(event.threadId)) return Effect.void;
        return scheduleRecheckDeferred(event.threadId);
      case "thread.settled":
      case "thread.archived":
      case "thread.deleted":
        if (!hasPendingDeferredOrTerminal(event.threadId)) return Effect.void;
        return scheduleThreadWork(
          event.threadId,
          Effect.sync(() => {
            deferredByThread.delete(event.threadId);
          }),
        );
      default:
        return Effect.void;
    }
  };

  const start: MasterAssistantRuntimeService["start"] = Effect.fn("MasterAssistantRuntime.start")(
    function* () {
      yield* forkParked(
        reconcile.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Master startup reconciliation failed", {
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      );
      yield* forkParked(
        Stream.runForEach(orchestrator.streamDomainEvents, processEvent).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Master feedback event stream failed", {
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      );
    },
  );

  return {
    reconcile,
    start,
    drain: FiberSet.awaitEmpty(workFibers),
  } satisfies MasterAssistantRuntimeService;
});
