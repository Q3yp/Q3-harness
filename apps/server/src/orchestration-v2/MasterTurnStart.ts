import type { RunId, ThreadId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { parseMasterDreamCommand, parseMasterInitCommand } from "@t3tools/shared/composerTrigger";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import { DEFAULT_MASTER_INIT_GUIDE } from "../workspace/MasterAssistantService.ts";
import type * as MasterMemoryService from "../workspace/MasterMemoryService.ts";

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

export const prepareMasterTurnContext = Effect.fn("MasterTurnStart.prepareContext")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly masterMemory: MasterMemoryService.MasterMemoryService["Service"] | undefined;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly sideChatKind: string | undefined;
    readonly sideChatContext: string;
    readonly runtimePolicy: Pick<
      ProviderAdapter.ProviderAdapterV2RuntimePolicy,
      "cwd" | "masterAssistant"
    >;
    readonly compact: boolean;
    readonly isMasterDream: boolean;
    readonly isMasterInit: boolean;
  }): Effect.fn.Return<ReadonlyArray<string>> {
    const { fileSystem, path, masterMemory, runtimePolicy } = input;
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

    return [dreamInstructions, initInstructions].filter((part) => part !== "");
  },
);
