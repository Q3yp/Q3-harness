import {
  applyModelPresetEffortDelta,
  type ModelPresetEffortAdjustment,
} from "@t3tools/client-runtime/composer-model-presets";
import { isReasoningControl } from "@t3tools/client-runtime/model-traits";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { ModelPreset } from "@t3tools/contracts/settings";
import { getProviderOptionCurrentLabel, getProviderOptionDescriptors } from "@t3tools/shared/model";

import { getProviderModelCapabilities } from "./providerModels";
import type { ProviderInstanceEntry } from "./providerInstances";
import { getDisplayModelName } from "./components/chat/providerIconUtils";

export interface ModelPresetDisplay {
  readonly preset: ModelPreset;
  readonly modelSelection: ModelSelection;
  readonly modifier: string;
  readonly effortDelta: number;
  readonly effortAdjustment: ModelPresetEffortAdjustment;
  readonly modelLabel: string;
  readonly optionsLabel: string | null;
  readonly summaryLabel: string;
  readonly providerLabel: string;
  readonly driverKind: ProviderDriverKind | null;
  readonly providerDisplayName: string;
  readonly acpRegistryAgentId: string | undefined;
  readonly acpRegistryIconUrl: string | undefined;
}

export function formatModelPresetSwitchLabel(
  presetName: string,
  adjustment: ModelPresetEffortAdjustment,
): string {
  if (adjustment.modifier.length === 0) return presetName;
  if (adjustment.supported && adjustment.effectiveLabel) {
    return `${presetName}${adjustment.modifier} (${adjustment.effectiveLabel})`;
  }
  return `${presetName}${adjustment.modifier}`;
}

function formatModelSelectionOptionsSummary(
  driverKind: ProviderDriverKind | null,
  models: ReadonlyArray<ServerProviderModel>,
  selection: ModelSelection,
): string | null {
  const options = selection.options;
  if (!options || options.length === 0) return null;

  const capabilities =
    driverKind === null ? null : getProviderModelCapabilities(models, selection.model, driverKind);
  const descriptors = capabilities
    ? getProviderOptionDescriptors({ caps: capabilities, selections: options })
    : [];

  const labels: string[] = [];
  for (const selected of options) {
    const descriptor = descriptors.find((candidate) => candidate.id === selected.id);
    if (descriptor) {
      if (descriptor.type === "boolean") {
        if (isReasoningControl(descriptor)) {
          labels.push(`${descriptor.label} ${selected.value === true ? "On" : "Off"}`);
        } else if (selected.value === true) {
          labels.push(descriptor.label);
        }
      } else {
        const currentLabel = getProviderOptionCurrentLabel(descriptor);
        if (currentLabel) labels.push(currentLabel);
      }
      continue;
    }
    if (typeof selected.value === "boolean") {
      if (selected.value) labels.push(selected.id);
    } else if (selected.value.trim().length > 0) {
      labels.push(selected.value);
    }
  }
  return labels.length > 0 ? labels.join(" · ") : null;
}

export function describeModelPreset(
  preset: ModelPreset,
  entries: ReadonlyArray<ProviderInstanceEntry>,
  effortDelta = 0,
): ModelPresetDisplay {
  const entry = entries.find(
    (candidate) => candidate.instanceId === preset.modelSelection.instanceId,
  );
  const models = entry?.models ?? [];
  const option = models.find((candidate) => candidate.slug === preset.modelSelection.model);
  const modelLabel = option ? getDisplayModelName(option) : preset.modelSelection.model;
  const driverKind = entry?.driverKind ?? null;
  const capabilities =
    driverKind === null
      ? null
      : getProviderModelCapabilities(models, preset.modelSelection.model, driverKind);
  const effortAdjustment = applyModelPresetEffortDelta({
    modelSelection: preset.modelSelection,
    capabilities,
    effortDelta,
  });
  const optionsLabel = formatModelSelectionOptionsSummary(
    driverKind,
    models,
    effortAdjustment.modelSelection,
  );
  const summaryLabel = optionsLabel ? `${modelLabel} · ${optionsLabel}` : modelLabel;
  const providerDisplayName = entry?.displayName ?? String(preset.modelSelection.instanceId);
  return {
    preset,
    modelSelection: effortAdjustment.modelSelection,
    modifier: effortAdjustment.modifier,
    effortDelta: effortAdjustment.effortDelta,
    effortAdjustment,
    modelLabel,
    optionsLabel,
    summaryLabel,
    providerLabel: option?.subProvider ?? providerDisplayName,
    driverKind,
    providerDisplayName,
    acpRegistryAgentId: entry?.acpRegistryAgentId,
    acpRegistryIconUrl: entry?.acpRegistryIconUrl,
  };
}
