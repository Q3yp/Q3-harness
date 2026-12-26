import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { parseMasterDreamCommand, parseMasterInitCommand } from "@t3tools/shared/composerTrigger";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import { DEFAULT_MASTER_INIT_GUIDE } from "../workspace/MasterAssistantService.ts";
import type * as MasterMemoryService from "../workspace/MasterMemoryService.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

const MASTER_GUIDE_MAX_CHARS = 16_000;

export function shouldDeliverTurnThroughHandoffs(input: {
  readonly carriesPendingContext: boolean;
  readonly isMasterDream: boolean;
  readonly isMasterInit: boolean;
  readonly hasMasterAssistant: boolean;
}): boolean {
  return (
    input.carriesPendingContext ||
    input.isMasterDream ||
    input.isMasterInit ||
    input.hasMasterAssistant
  );
}

export interface ParsedMasterTurnCommand {
  readonly isMasterDream: boolean;
  readonly isMasterInit: boolean;
  readonly promptText: string;
}

export function parseMasterTurnCommand(input: {
  readonly hasMasterAssistant: boolean;
  readonly projectedMessageText: string;
}): ParsedMasterTurnCommand {
  const masterDreamCommand = input.hasMasterAssistant
    ? parseMasterDreamCommand(input.projectedMessageText)
    : null;
  const masterInitCommand =
    input.hasMasterAssistant && masterDreamCommand === null
      ? parseMasterInitCommand(input.projectedMessageText)
      : null;
  return {
    isMasterDream: masterDreamCommand !== null,
    isMasterInit: masterInitCommand !== null,
    promptText:
      masterDreamCommand !== null
        ? masterDreamCommand.prompt
        : masterInitCommand !== null
          ? masterInitCommand.prompt
          : input.projectedMessageText,
  };
}

function wrapMasterGuide(tag: string, content: string): string {
  const trimmed = content.trim();
  if (trimmed.length === 0) return "";
  const capped =
    trimmed.length > MASTER_GUIDE_MAX_CHARS
      ? `${trimmed.slice(0, MASTER_GUIDE_MAX_CHARS)}\n...`
      : trimmed;
  return `<${tag}>\n${capped}\n</${tag}>`;
}

function formatDreamIncrementalContext(input: {
  readonly lastDreamAt: string | null;
  readonly updatedMasterThreadIds: ReadonlyArray<ThreadId>;
}): string {
  const lastDreamLine = `Last dream: ${input.lastDreamAt ?? "never"}`;
  const header =
    input.lastDreamAt === null
      ? "Active Master threads (newest first; use t3_thread_read):"
      : "Updated Master threads since last dream (newest first; use t3_thread_read):";
  const lines =
    input.updatedMasterThreadIds.length === 0
      ? [lastDreamLine, `${header} none`]
      : [lastDreamLine, header, ...input.updatedMasterThreadIds.map((id) => `- ${id}`)];
  return `<dream_context>\n${lines.join("\n")}\n</dream_context>`;
}

export const prepareMasterTurnContext = Effect.fn("MasterTurnStart.prepareContext")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly masterMemory: MasterMemoryService.MasterMemoryService["Service"] | undefined;
    readonly projectionStore?:
      | Pick<ProjectionStore.ProjectionStoreV2["Service"], "listActiveShellIndex" | "getThread">
      | undefined;
    readonly projectId?: ProjectId | undefined;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly sideChatKind: string | undefined;
    readonly sideChatContext: string;
    readonly runtimePolicy: Pick<
      ProviderAdapter.ProviderAdapterRuntimePolicy,
      "cwd" | "masterAssistant"
    >;
    readonly compact: boolean;
    readonly isMasterDream: boolean;
    readonly isMasterInit: boolean;
  }): Effect.fn.Return<ReadonlyArray<string>> {
    const { fileSystem, path, masterMemory, projectionStore, projectId, runtimePolicy } = input;
    const isDreamSideChat = input.sideChatKind === "dream";
    const isDreamTurn = input.isMasterDream || (isDreamSideChat && input.sideChatContext !== "");
    const masterAssistant = runtimePolicy.masterAssistant;

    const dreamDocsRoot =
      !input.compact && isDreamTurn && masterAssistant !== undefined
        ? masterAssistant.path
        : !input.compact &&
            isDreamSideChat &&
            input.sideChatContext !== "" &&
            runtimePolicy.cwd !== null
          ? runtimePolicy.cwd
          : null;
    const dreamInstructions =
      dreamDocsRoot !== null
        ? yield* fileSystem.readFileString(path.join(dreamDocsRoot, "DREAM.md")).pipe(
            Effect.map((content) => wrapMasterGuide("dream_instructions", content)),
            Effect.orElseSucceed(() => ""),
          )
        : "";
    let dreamContext = "";
    if (!input.compact && isDreamTurn && masterAssistant !== undefined) {
      const dreamState =
        masterMemory !== undefined
          ? yield* masterMemory
              .readDreamState(masterAssistant.path)
              .pipe(Effect.orElseSucceed(() => null))
          : null;
      const lastDreamAt = dreamState?.lastDreamAt ?? null;
      const lastDreamAtMs = lastDreamAt !== null ? Date.parse(lastDreamAt) : Number.NaN;
      let updatedMasterThreadIds: ReadonlyArray<ThreadId> = [];
      if (projectionStore !== undefined && projectId !== undefined) {
        const index = yield* projectionStore
          .listActiveShellIndex()
          .pipe(Effect.orElseSucceed(() => []));
        const candidateIds = index
          .filter((entry) => entry.projectId === projectId && isListedThreadLineage(entry.lineage))
          .map((entry) => entry.id);
        const rows = (yield* Effect.forEach(candidateIds, (candidateId) =>
          projectionStore.getThread(candidateId).pipe(Effect.option),
        )).flatMap((option) =>
          Option.isSome(option) &&
          option.value.projectId === projectId &&
          option.value.deletedAt === null &&
          option.value.archivedAt === null &&
          isListedThreadLineage(option.value.lineage)
            ? [option.value]
            : [],
        );
        updatedMasterThreadIds = rows
          .filter(
            (row) =>
              !Number.isFinite(lastDreamAtMs) ||
              DateTime.toEpochMillis(row.updatedAt) > lastDreamAtMs,
          )
          .toSorted((left, right) => {
            const updatedDiff =
              DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt);
            return updatedDiff !== 0 ? updatedDiff : left.id.localeCompare(right.id);
          })
          .map((row) => row.id);
      }
      dreamContext = formatDreamIncrementalContext({ lastDreamAt, updatedMasterThreadIds });
    }
    const initInstructions =
      !input.compact && input.isMasterInit && masterAssistant !== undefined
        ? yield* fileSystem.readFileString(path.join(masterAssistant.path, "INIT.md")).pipe(
            Effect.orElseSucceed(() => DEFAULT_MASTER_INIT_GUIDE),
            Effect.map((content) => wrapMasterGuide("init_instructions", content)),
          )
        : "";
    if (
      !input.compact &&
      isDreamTurn &&
      masterMemory !== undefined &&
      masterAssistant !== undefined
    ) {
      yield* masterMemory.beginDreamPass(masterAssistant.path, input.threadId).pipe(Effect.ignore);
    }

    if (
      !input.compact &&
      !isDreamSideChat &&
      !input.isMasterDream &&
      masterMemory !== undefined &&
      masterAssistant !== undefined
    ) {
      yield* masterMemory.beginTurnSnapshot(masterAssistant.path, input.runId).pipe(Effect.ignore);
    }

    return [dreamInstructions, dreamContext, initInstructions].filter((part) => part !== "");
  },
);
