import {
  CommandId,
  MessageId,
  isListedThreadLineage,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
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
  const workFibers = yield* FiberSet.make<void>();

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
      readonly userMessageId?: MessageId | null;
      readonly includeTurnItems?: boolean;
    } = {},
  ) {
    const masterProjectId = yield* resolveMasterProjectId();
    if (masterProjectId === null) return null;

    const projection = yield* projections
      .getThreadRecords(
        threadId,
        options.includeTurnItems
          ? ["messages", "runs", "attempts", "runtimeRequests", "turnItems"]
          : ["messages", "runs", "attempts", "runtimeRequests"],
        {
          messageRoles: ["assistant"],
          ...(options.runId ? { messageRunIds: [options.runId] } : { recentMessageLimit: 4 }),
          turnItemTypes: options.includeTurnItems
            ? ["proposed_plan", "user_input_request", "approval_request"]
            : [],
          ...(options.includeTurnItems && options.runId ? { turnItemRunIds: [options.runId] } : {}),
        },
      )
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

    const matchingRun =
      options.runId != null
        ? projection.value.runs.find((run) => run.id === options.runId)
        : undefined;
    const effectiveUserMessageId = options.userMessageId ?? matchingRun?.userMessageId ?? null;
    const userMessage =
      effectiveUserMessageId === null
        ? null
        : yield* projections
            .getThreadRecords(threadId, ["messages"], {
              messageIds: [effectiveUserMessageId],
              turnItemTypes: [],
            })
            .pipe(
              Effect.map(
                (records) =>
                  records.messages.find((message) => message.id === effectiveUserMessageId) ?? null,
              ),
              Effect.orElseSucceed(() => null),
            );

    let targetMasterThreadId: ThreadId | null = thread.launchedByMasterThreadId ?? null;
    let isMasterTracked =
      thread.launchedByMaster === true || thread.launchedByMasterThreadId !== undefined;
    if (
      userMessage?.senderThreadId !== undefined &&
      (yield* isListedMasterThread(masterProjectId, userMessage.senderThreadId))
    ) {
      isMasterTracked = true;
      targetMasterThreadId = userMessage.senderThreadId;
    }
    if (!isMasterTracked) return null;

    return {
      ...projection.value,
      userMessage,
      targetMasterThreadId,
    };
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

    if (status !== "completed" && status !== "failed") return;

    const projection = yield* loadTrackedThread(event.threadId, {
      runId: event.payload.id,
      userMessageId: event.payload.userMessageId,
      includeTurnItems: true,
    });
    if (projection === null) return;

    const { thread, messages, attempts, runtimeRequests, turnItems, userMessage } = projection;
    const isMaintenanceTurn =
      userMessage !== null &&
      (userMessage.idleCompaction !== undefined || isSlashCommandMessage(userMessage));
    if (isMaintenanceTurn && status === "completed") {
      return;
    }

    const activeAttempt =
      event.payload.activeAttemptId === null
        ? undefined
        : attempts.find((attempt) => attempt.id === event.payload.activeAttemptId);
    const interactionMode = activeAttempt?.startedModes?.interactionMode ?? thread.interactionMode;
    const isPlanOnlyTurn =
      interactionMode === "plan" ||
      turnItems.some((item) => item.runId === event.payload.id && item.type === "proposed_plan");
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
        yield* masterMemory.recordDreamSignal(masterRoot, projection.thread.id);
      }
    }

    const link = yield* formatTargetLink(thread.id, thread.title);
    const lastMessage = latestAssistantMessage(messages, event.payload.id);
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
      preferredMasterThreadId: projection.targetMasterThreadId,
      eventKey: `run:${status}:${thread.id}:${event.payload.id}`,
      outcome: status === "completed" ? "completed" : "failed",
      summary: `${thread.title} ${status === "completed" ? "completed" : "failed"}`,
      text: body,
      detail: body,
    });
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
        return handleRunTerminal(event).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Master feedback run handler failed", {
                threadId: event.threadId,
                cause: Cause.pretty(cause),
              }),
          ),
          FiberSet.run(workFibers),
          Effect.asVoid,
        );
      case "runtime-request.updated":
        if (event.payload.status !== "pending") return Effect.void;
        return handleRuntimeRequestPending(event).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Master feedback request handler failed", {
                threadId: event.threadId,
                cause: Cause.pretty(cause),
              }),
          ),
          FiberSet.run(workFibers),
          Effect.asVoid,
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
