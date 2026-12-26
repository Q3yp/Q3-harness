import { mSource, msg } from "gt-react";
import {
  applyModelPresetEffortDelta,
  resolveComposerPromptModelPresets,
  type ResolvedComposerPromptModelPresets,
} from "@t3tools/client-runtime/composer-model-presets";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { ModelPreset } from "@t3tools/contracts/settings";

import type { MessageResolver } from "~/i18n/messages";
import { formatModelPresetSwitchLabel } from "../../modelPresets";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import { getProviderModelCapabilities } from "../../providerModels";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { getComposerPromptInjectionState, getComposerProviderState } from "./composerProviderState";

export interface PresetSendWarning {
  readonly title: string;
  readonly description: string;
}

export function resolveComposerPresetForSend(input: {
  readonly promptAtSend: string;
  readonly promptForSend: string;
  readonly multipleModelSelections: ReadonlyArray<ModelSelection> | null;
  readonly presets: ReadonlyArray<ModelPreset>;
}): ResolvedComposerPromptModelPresets {
  if (input.multipleModelSelections !== null) {
    return { kind: "none" };
  }
  // Match leading ^preset against the raw user prompt before reply/annotation prefixes are prepended.
  const leadingSubagent = resolveComposerPromptModelPresets(input.promptAtSend, input.presets);
  if (leadingSubagent.kind === "subagent") {
    return leadingSubagent;
  }
  return resolveComposerPromptModelPresets(input.promptForSend, input.presets);
}

function resolveReadyPresetProvider(
  providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>,
  preset: ModelPreset,
  resolve: MessageResolver = mSource,
):
  | { readonly ok: true; readonly providerEntry: ProviderInstanceEntry }
  | { readonly ok: false; readonly warning: PresetSendWarning } {
  const providerEntry = providerInstanceEntries.find(
    (entry) => entry.instanceId === preset.modelSelection.instanceId,
  );
  if (!providerEntry || !isProviderInstancePickerReady(providerEntry)) {
    return {
      ok: false,
      warning: {
        title: resolve(msg("Model preset unavailable")),
        description: resolve(
          msg`The provider for preset ${{ name: preset.name }} is currently unavailable.`,
        ),
      },
    };
  }
  return { ok: true, providerEntry };
}

export function validateSubagentPresetSend(input: {
  readonly isServerThread: boolean;
  readonly activeMessageCount: number;
  readonly hasNonTextContent: boolean;
  readonly taskText: string;
  readonly preset: ModelPreset;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly resolve?: MessageResolver;
}): PresetSendWarning | null {
  const resolve = input.resolve ?? mSource;
  if (!input.isServerThread || input.activeMessageCount === 0) {
    return {
      title: resolve(msg("Start this thread first")),
      description: resolve(
        msg("Send a message in this thread before starting a subagent with ^preset."),
      ),
    };
  }
  if (input.hasNonTextContent) {
    return {
      title: resolve(msg("Subagent messages support text only")),
      description: resolve(
        msg(
          "Remove attachments, replies, or attached context before starting a subagent with ^preset.",
        ),
      ),
    };
  }
  if (input.taskText.length === 0) {
    return {
      title: resolve(msg("Add a message for the subagent")),
      description: resolve(msg("Write instructions after ^preset to send to the subagent.")),
    };
  }
  const providerCheck = resolveReadyPresetProvider(
    input.providerInstanceEntries,
    input.preset,
    resolve,
  );
  return providerCheck.ok ? null : providerCheck.warning;
}

export interface PresetModelSwitchTurnConfig {
  readonly effectivePromptForSend: string;
  readonly effectiveModelSelection: ModelSelection;
  readonly effectiveProvider: ProviderDriverKind;
  readonly effectiveModel: string;
  readonly effectiveProviderModels: ReadonlyArray<ServerProviderModel>;
  readonly effectivePromptEffort: string | null;
  readonly switchedPresetName: string;
}

export function resolveAdjustedPresetModelSelection(input: {
  readonly preset: ModelPreset;
  readonly effortDelta?: number;
  readonly providerEntry: ProviderInstanceEntry;
}) {
  const capabilities = getProviderModelCapabilities(
    input.providerEntry.models,
    input.preset.modelSelection.model,
    input.providerEntry.driverKind,
  );
  return applyModelPresetEffortDelta({
    modelSelection: input.preset.modelSelection,
    capabilities,
    effortDelta: input.effortDelta ?? 0,
  });
}

export function resolvePresetSwitchTurnConfig(input: {
  readonly preset: ModelPreset;
  readonly effortDelta?: number;
  readonly cleanedPrompt: string;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
}):
  | { readonly ok: true; readonly config: PresetModelSwitchTurnConfig }
  | { readonly ok: false; readonly warning: PresetSendWarning } {
  const providerCheck = resolveReadyPresetProvider(input.providerInstanceEntries, input.preset);
  if (!providerCheck.ok) {
    return providerCheck;
  }
  const { providerEntry } = providerCheck;
  const effortAdjustment = resolveAdjustedPresetModelSelection({
    preset: input.preset,
    ...(input.effortDelta !== undefined ? { effortDelta: input.effortDelta } : {}),
    providerEntry,
  });
  const effectiveModelSelection = effortAdjustment.modelSelection;
  const providerState = getComposerProviderState({
    provider: providerEntry.driverKind,
    model: effectiveModelSelection.model,
    models: providerEntry.models,
    modelOptions: effectiveModelSelection.options,
    promptInjectionState: getComposerPromptInjectionState(input.cleanedPrompt),
  });
  return {
    ok: true,
    config: {
      effectivePromptForSend: input.cleanedPrompt,
      effectiveModelSelection,
      effectiveProvider: providerEntry.driverKind,
      effectiveModel: effectiveModelSelection.model,
      effectiveProviderModels: providerEntry.models,
      effectivePromptEffort: providerState.promptEffort,
      switchedPresetName: formatModelPresetSwitchLabel(input.preset.name, effortAdjustment),
    },
  };
}

export function warnIfSubagentPresetInQueuedEdit(
  promptAtSend: string,
  presets: ReadonlyArray<ModelPreset>,
  resolve: MessageResolver = mSource,
): boolean {
  if (resolveComposerPromptModelPresets(promptAtSend, presets).kind !== "subagent") {
    return false;
  }
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: resolve(msg("Queued message not updated")),
      description: resolve(
        msg("A queued message can't launch a subagent. Remove the leading ^preset to save it."),
      ),
    }),
  );
  return true;
}

export async function executeSubagentPresetSend(input: {
  readonly isServerThread: boolean;
  readonly activeMessageCount: number;
  readonly hasNonTextContent: boolean;
  readonly taskText: string;
  readonly preset: ModelPreset;
  readonly effortDelta?: number;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runtimeMode: RuntimeMode;
  readonly setInFlight: (inFlight: boolean) => void;
  readonly startDelegatedSubagent: (request: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly threadId: ThreadId;
      readonly task: string;
      readonly title: string;
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: typeof DEFAULT_INTERACTION_MODE;
      readonly creationSource: "web";
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly setThreadError: (threadId: ThreadId, error: string | null) => void;
  readonly clearDraftPromptAndCursor: () => void;
}): Promise<void> {
  const warning = validateSubagentPresetSend({
    isServerThread: input.isServerThread,
    activeMessageCount: input.activeMessageCount,
    hasNonTextContent: input.hasNonTextContent,
    taskText: input.taskText,
    preset: input.preset,
    providerInstanceEntries: input.providerInstanceEntries,
  });
  if (warning !== null) {
    toastManager.add(stackedThreadToast({ type: "warning", ...warning }));
    return;
  }
  const providerCheck = resolveReadyPresetProvider(input.providerInstanceEntries, input.preset);
  if (!providerCheck.ok) {
    toastManager.add(stackedThreadToast({ type: "warning", ...providerCheck.warning }));
    return;
  }
  const effectiveModelSelection = resolveAdjustedPresetModelSelection({
    preset: input.preset,
    ...(input.effortDelta !== undefined ? { effortDelta: input.effortDelta } : {}),
    providerEntry: providerCheck.providerEntry,
  }).modelSelection;
  input.setInFlight(true);
  const subagentResult = await input.startDelegatedSubagent({
    environmentId: input.environmentId,
    input: {
      threadId: input.threadId,
      task: input.taskText,
      title: input.preset.name,
      modelSelection: effectiveModelSelection,
      runtimeMode: input.runtimeMode,
      interactionMode: DEFAULT_INTERACTION_MODE,
      creationSource: "web",
    },
  });
  input.setInFlight(false);
  if (subagentResult._tag === "Failure") {
    if (isAtomCommandInterrupted(subagentResult)) return;
    const message =
      thrownErrorMessage(squashAtomCommandFailure(subagentResult), mSource) ??
      mSource(msg("Failed to start subagent."));
    input.setThreadError(input.threadId, message);
    return;
  }
  input.setThreadError(input.threadId, null);
  input.clearDraftPromptAndCursor();
}

export async function executePresetOnlyModelSwitch(input: {
  readonly isServerThread: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly modelSelection: ModelSelection;
  readonly switchedLabel: string;
  readonly setInFlight: (inFlight: boolean) => void;
  readonly setThreadModelSelection: (request: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly threadId: ThreadId;
      readonly modelSelection: ModelSelection;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly setDraftModelSelection: (modelSelection: ModelSelection) => void;
  readonly releaseDraftModelSelection: (
    ref: ReturnType<typeof scopeThreadRef>,
    modelSelection: ModelSelection,
  ) => void;
  readonly setThreadError: (threadId: ThreadId, error: string | null) => void;
  readonly clearDraftPromptAndCursor: () => void;
}): Promise<void> {
  if (input.isServerThread) {
    input.setInFlight(true);
    const switchResult = await input.setThreadModelSelection({
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        modelSelection: input.modelSelection,
      },
    });
    input.setInFlight(false);
    if (switchResult._tag === "Failure") {
      if (isAtomCommandInterrupted(switchResult)) return;
      const message =
        thrownErrorMessage(squashAtomCommandFailure(switchResult), mSource) ??
        mSource(msg("Failed to switch model."));
      input.setThreadError(input.threadId, message);
      return;
    }
  }
  input.setDraftModelSelection(input.modelSelection);
  if (input.isServerThread) {
    input.releaseDraftModelSelection(
      scopeThreadRef(input.environmentId, input.threadId),
      input.modelSelection,
    );
  }
  input.setThreadError(input.threadId, null);
  input.clearDraftPromptAndCursor();
  toastManager.add({
    type: "success",
    title: mSource(msg`Switched model to ${{ name: input.switchedLabel }}`),
    timeout: 3_000,
  });
}
