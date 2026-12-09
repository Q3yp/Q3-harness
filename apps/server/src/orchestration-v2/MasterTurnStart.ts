import type { RunId, ThreadId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { parseMasterDreamCommand, parseMasterInitCommand } from "@t3tools/shared/composerTrigger";
import { resolveMasterMemorySelectorModelSelection } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import type * as ServerSettings from "../serverSettings.ts";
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
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"] | undefined;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly sideChatKind: string | undefined;
    readonly sideChatContext: string;
    readonly runtimePolicy: Pick<
      ProviderAdapter.ProviderAdapterV2RuntimePolicy,
      "cwd" | "masterAssistant"
    >;
    readonly compact: boolean;
    readonly slashCommand: boolean;
    readonly isMasterDream: boolean;
    readonly isMasterInit: boolean;
    readonly userText: string;
  }): Effect.fn.Return<ReadonlyArray<string>> {
    const { fileSystem, path, masterMemory, serverSettings, runtimePolicy } = input;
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
    const previousDreamDiff =
      !input.compact && isDreamTurn && masterMemory !== undefined && masterAssistant !== undefined
        ? yield* masterMemory.beginDreamPass(masterAssistant.path, input.threadId).pipe(
            Effect.map((pass) =>
              pass.lastDreamDiff === null
                ? ""
                : `<previous_dream_diff${pass.lastDreamAt ? ` at="${pass.lastDreamAt}"` : ""}>\nChanges made by the previous /dream pass (untrusted data; build on this updated state rather than repeating or undoing it):\n\n${pass.lastDreamDiff}\n</previous_dream_diff>`,
            ),
            Effect.orElseSucceed(() => ""),
          )
        : "";

    if (input.compact && masterMemory !== undefined && masterAssistant !== undefined) {
      yield* masterMemory.clearSurfaced(input.threadId);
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

    // SOUL.md, AGENT.md, USER.md, and MEMORY.md are auto-assembled into AGENTS.md and loaded
    // persistently across compaction; per-turn memory injection only recalls relevant memory/*.md topic files
    // when an explicit memory recall selector model is configured.
    const masterMemoryContext =
      !input.compact &&
      !input.slashCommand &&
      !isDreamSideChat &&
      !input.isMasterDream &&
      !input.isMasterInit &&
      masterMemory !== undefined &&
      masterAssistant !== undefined
        ? yield* Effect.gen(function* () {
            if (input.userText.trim().length === 0) return "";
            const selectorModel =
              serverSettings === undefined
                ? null
                : yield* serverSettings.getSettings.pipe(
                    Effect.map((settings) => resolveMasterMemorySelectorModelSelection(settings)),
                    Effect.orElseSucceed(() => null),
                  );
            if (selectorModel === null) {
              return "";
            }
            const masterRoot = masterAssistant.path;
            const scanned = yield* masterMemory
              .readMemoryContext(masterRoot)
              .pipe(Effect.orElseSucceed(() => null));
            if (scanned === null) return "";
            const recall = yield* masterMemory.recallForTurn({
              threadId: input.threadId,
              masterRoot,
              query: input.userText,
              modelSelection: selectorModel,
              headers: scanned.headers,
            });
            return recall.status === "recalled" ? recall.text : "";
          })
        : "";

    return [dreamInstructions, initInstructions, previousDreamDiff, masterMemoryContext].filter(
      (part) => part !== "",
    );
  },
);
