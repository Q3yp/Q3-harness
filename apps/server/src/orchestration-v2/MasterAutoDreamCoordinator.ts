import { CommandId, MessageId, ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_DREAM_PROMPT,
  parseMasterDreamCommand,
  parseMasterInitCommand,
} from "@t3tools/shared/composerTrigger";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ServerSettings from "../serverSettings.ts";
import type * as MasterAssistantService from "../workspace/MasterAssistantService.ts";
import * as MasterMemoryService from "../workspace/MasterMemoryService.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

export function makeMasterAutoDreamCoordinator(deps: {
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly masterAssistant: MasterAssistantService.MasterAssistantService["Service"] | undefined;
  readonly masterMemory: MasterMemoryService.MasterMemoryService["Service"] | undefined;
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"] | undefined;
}) {
  const { orchestrator, projections, masterAssistant, masterMemory, serverSettings } = deps;

  const ACTIVE_RUN_STATUSES = ["queued", "preparing", "starting", "running", "waiting"] as const;

  const isThreadBusy = Effect.fn("MasterAssistantRuntime.isThreadBusy")(function* (
    threadId: ThreadId,
  ) {
    const records = yield* projections
      .getThreadRecords(threadId, ["runs", "runtimeRequests"], { turnItemTypes: [] })
      .pipe(Effect.option);
    if (Option.isNone(records)) return false;
    return (
      records.value.runs.some((run) =>
        (ACTIVE_RUN_STATUSES as ReadonlyArray<string>).includes(run.status),
      ) || records.value.runtimeRequests.some((req) => req.status === "pending")
    );
  });

  const hasBusyMasterOrDreamThread = Effect.fn("MasterAssistantRuntime.hasBusyMasterOrDreamThread")(
    function* (masterProjectId: ProjectId) {
      const index = yield* projections.listActiveShellIndex().pipe(Effect.orElseSucceed(() => []));
      const relevant = index.filter(
        (entry) =>
          entry.projectId === masterProjectId &&
          (entry.lineage.sideChatKind === "dream" || isListedThreadLineage(entry.lineage)),
      );
      for (const entry of relevant) {
        if (yield* isThreadBusy(entry.id)) return true;
      }
      return false;
    },
  );

  const maybeTriggerAutoDream = Effect.fn("MasterAssistantRuntime.maybeTriggerAutoDream")(
    function* (masterProjectId: ProjectId, masterThreadId: ThreadId, triggerRunId: string) {
      if (masterAssistant === undefined || masterMemory === undefined) return;
      const enabled =
        serverSettings === undefined
          ? true
          : yield* serverSettings.getSettings.pipe(
              Effect.map((settings) => settings.masterAutoDreamEnabled),
              Effect.orElseSucceed(() => true),
            );
      if (!enabled) return;

      // Require every active Master instance to be idle and no Dream session already running globally.
      if (yield* hasBusyMasterOrDreamThread(masterProjectId)) return;

      const masterRoot = yield* masterAssistant.masterRoot.pipe(
        Effect.orElseSucceed(() => null as string | null),
      );
      if (masterRoot === null) return;
      const dreamThreadId = ThreadId.make(`thread:auto-dream:${triggerRunId}`);
      const acquired = yield* masterMemory.tryAcquireDreamLock(masterRoot, dreamThreadId);
      if (!acquired) return;
      const forked = yield* orchestrator
        .dispatch({
          type: "thread.fork",
          commandId: CommandId.make(`command:master-auto-dream:fork:${triggerRunId}`),
          sourceThreadId: masterThreadId,
          targetThreadId: dreamThreadId,
          sourcePoint: { type: "latest_stable" },
          title: "AutoDream consolidation",
          sideChat: true,
          sideChatKind: "dream",
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.as(true),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Failed to fork Master AutoDream side thread", {
                masterThreadId,
                dreamThreadId,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(false)),
          ),
        );
      if (!forked) {
        yield* masterMemory.releaseDreamLock(masterRoot, dreamThreadId);
        return;
      }

      const started = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:master-auto-dream:prompt:${triggerRunId}`),
          threadId: dreamThreadId,
          messageId: MessageId.make(`message:master-auto-dream:prompt:${triggerRunId}`),
          text: DEFAULT_DREAM_PROMPT,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.as(true),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Failed to start Master AutoDream consolidation pass", {
                masterThreadId,
                dreamThreadId,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(false)),
          ),
        );
      if (!started) {
        yield* orchestrator
          .dispatch({
            type: "thread.delete",
            commandId: CommandId.make(`command:master-auto-dream:cleanup:${triggerRunId}`),
            threadId: dreamThreadId,
            onlyIfUnused: true,
          })
          .pipe(Effect.ignore);
        yield* masterMemory.releaseDreamLock(masterRoot, dreamThreadId);
      }
    },
  );

  /**
   * Handles terminal `run.updated` events belonging to the Master project itself (Dream side threads,
   * inline `/dream`, `/init`, and ordinary Master turns). Returns `true` when the event belonged to Master.
   */
  const handleMasterProjectRunTerminal = Effect.fn(
    "MasterAssistantRuntime.handleMasterProjectRunTerminal",
  )(function* (
    masterProjectId: ProjectId,
    event: Extract<OrchestrationV2DomainEvent, { readonly type: "run.updated" }>,
  ) {
    if (masterAssistant === undefined || masterMemory === undefined) return false;
    const eventThread = yield* projections.getThread(event.threadId).pipe(Effect.option);
    if (Option.isNone(eventThread) || eventThread.value.projectId !== masterProjectId) {
      return false;
    }

    const status = event.payload.status;
    const masterRoot = yield* masterAssistant.masterRoot.pipe(
      Effect.orElseSucceed(() => null as string | null),
    );
    if (masterRoot === null) return true;

    if (eventThread.value.lineage.sideChatKind === "dream") {
      if (status === "completed") {
        yield* masterMemory.completeDreamPass(masterRoot, {
          threadId: eventThread.value.id,
          runId: event.payload.id,
        });
        yield* masterAssistant.assembleAgentsMd.pipe(Effect.ignore);
      } else {
        yield* masterMemory.releaseDreamLock(masterRoot, eventThread.value.id);
      }
      yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make(
            `command:master-dream:settle:${eventThread.value.id}:${event.payload.id}`,
          ),
          threadId: eventThread.value.id,
          expectedLatestRunId: event.payload.id,
        })
        .pipe(Effect.ignore);
      return true;
    }

    if (isListedThreadLineage(eventThread.value.lineage)) {
      const runUserMessage = yield* projections
        .getThreadRecords(eventThread.value.id, ["messages"], {
          messageIds: [event.payload.userMessageId],
          turnItemTypes: [],
        })
        .pipe(
          Effect.map(
            (records) =>
              records.messages.find((message) => message.id === event.payload.userMessageId) ??
              null,
          ),
          Effect.orElseSucceed(() => null),
        );
      if (runUserMessage !== null && parseMasterDreamCommand(runUserMessage.text) !== null) {
        if (status === "completed") {
          yield* masterMemory.completeDreamPass(masterRoot, {
            threadId: eventThread.value.id,
            runId: event.payload.id,
          });
          yield* masterAssistant.assembleAgentsMd.pipe(Effect.ignore);
        } else {
          yield* masterMemory.releaseDreamLock(masterRoot, eventThread.value.id);
        }
        return true;
      }
      const turnFileItems =
        status === "completed"
          ? yield* projections
              .getThreadRecords(eventThread.value.id, ["turnItems"], {
                turnItemTypes: ["file_change"],
                turnItemRunIds: [event.payload.id],
              })
              .pipe(
                Effect.map((records) => records.turnItems),
                Effect.orElseSucceed(() => [] as ReadonlyArray<OrchestrationV2TurnItem>),
              )
          : [];
      const turnChanges =
        status === "completed"
          ? MasterMemoryService.extractCompletedTurnFileChanges(masterRoot, turnFileItems)
          : [];
      const turnSnapshot = yield* masterMemory
        .completeTurnSnapshot(masterRoot, {
          threadId: eventThread.value.id,
          runId: event.payload.id,
          commit: status === "completed",
          turnFileChanges: turnChanges,
        })
        .pipe(Effect.orElseSucceed(() => ({ hadSnapshot: false, recorded: false })));
      if (status === "completed") {
        if (turnSnapshot.recorded) {
          yield* masterAssistant.assembleAgentsMd.pipe(Effect.ignore);
        } else if (!turnSnapshot.hadSnapshot && turnChanges.length > 0) {
          // Fallback when the server restarted mid-turn and the pre-turn snapshot was lost.
          yield* masterMemory
            .recordChangeFiles({
              masterRoot,
              kind: "turn",
              files: turnChanges,
              threadId: eventThread.value.id,
              runId: event.payload.id,
            })
            .pipe(Effect.ignore);
          yield* masterAssistant.assembleAgentsMd.pipe(Effect.ignore);
        }
      }
      if (runUserMessage !== null && parseMasterInitCommand(runUserMessage.text) !== null) {
        if (status === "completed") {
          yield* masterAssistant.assembleAgentsMd.pipe(Effect.ignore);
        }
        return true;
      }
      // Ordinary Master turns do not count toward AutoDream; they only serve as the idle check point.
      if (status === "completed") {
        yield* maybeTriggerAutoDream(masterProjectId, eventThread.value.id, event.payload.id);
      }
    }
    return true;
  });

  return {
    handleMasterProjectRunTerminal,
  };
}
