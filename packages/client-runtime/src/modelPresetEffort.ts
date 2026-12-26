import type {
  ModelCapabilities,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  getProviderOptionCurrentLabel,
  withLegacyUltracodeEffort,
} from "@t3tools/shared/model";

import {
  isReasoningControl,
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "./modelTraits.ts";

type SelectOptionDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;
type SelectOptionChoice = SelectOptionDescriptor["options"][number];

const DEFAULT_PLACEHOLDER_IDS: ReadonlySet<string> = new Set([
  DEFAULT_VARIANT_CHOICE_ID.toLowerCase(),
  "default",
  "auto",
  "inherit",
]);

const EFFORT_RANK_BY_TOKEN: ReadonlyMap<string, number> = new Map([
  ["none", 0],
  ["off", 0],
  ["disabled", 0],
  ["no", 0],
  ["false", 0],
  ["0", 0],
  ["minimal", 1],
  ["min", 1],
  ["lowest", 1],
  ["tiny", 1],
  ["xlow", 2],
  ["extra-low", 2],
  ["extra_low", 2],
  ["extralow", 2],
  ["very-low", 2],
  ["very_low", 2],
  ["verylow", 2],
  ["low", 3],
  ["fast", 3],
  ["light", 3],
  ["brief", 3],
  ["concise", 3],
  ["quick", 3],
  ["small", 3],
  ["s", 3],
  ["low-medium", 4],
  ["low_medium", 4],
  ["medium-low", 4],
  ["medium_low", 4],
  ["medium", 5],
  ["med", 5],
  ["moderate", 5],
  ["normal", 5],
  ["standard", 5],
  ["balanced", 5],
  ["mid", 5],
  ["m", 5],
  ["medium-high", 6],
  ["medium_high", 6],
  ["high-medium", 6],
  ["high_medium", 6],
  ["high", 7],
  ["deep", 7],
  ["thorough", 7],
  ["extended", 7],
  ["detailed", 7],
  ["large", 7],
  ["l", 7],
  ["xhigh", 8],
  ["extra-high", 8],
  ["extra_high", 8],
  ["extrahigh", 8],
  ["very-high", 8],
  ["very_high", 8],
  ["veryhigh", 8],
  ["xl", 8],
  ["max", 9],
  ["maximum", 9],
  ["highest", 9],
  ["full", 9],
  ["extreme", 9],
  ["ultra", 10],
  ["xxl", 10],
]);

const MEDIUM_RANK = 5;
const EFFORT_PREFIX_REGEX = /^(?:thinking|thought|effort|reasoning|level)[_-]+/u;
const PURE_INTEGER_REGEX = /^\d+$/u;

export interface ModelPresetEffortAdjustment {
  readonly modelSelection: ModelSelection;
  readonly effortDelta: number;
  readonly modifier: string;
  readonly supported: boolean;
  readonly changed: boolean;
  readonly clamped: boolean;
  readonly clampedBound: "min" | "max" | null;
  readonly baseLabel: string | null;
  readonly effectiveLabel: string | null;
  readonly descriptorId: string | null;
}

function formatModelPresetEffortModifier(effortDelta: number): string {
  if (!Number.isFinite(effortDelta) || effortDelta === 0) return "";
  const count = Math.trunc(Math.abs(effortDelta));
  return effortDelta > 0 ? "+".repeat(count) : "-".repeat(count);
}

function isDefaultPlaceholderOption(optionId: string): boolean {
  return DEFAULT_PLACEHOLDER_IDS.has(optionId.trim().toLowerCase());
}

function lookupEffortRank(raw: string): number | null {
  const normalized = raw.trim().toLowerCase().replace(/\s+/gu, "-");
  if (normalized.length === 0) return null;
  const direct = EFFORT_RANK_BY_TOKEN.get(normalized);
  if (direct !== undefined) return direct;
  const stripped = normalized.replace(EFFORT_PREFIX_REGEX, "");
  if (stripped !== normalized) {
    const afterPrefix = EFFORT_RANK_BY_TOKEN.get(stripped);
    if (afterPrefix !== undefined) return afterPrefix;
  }
  return null;
}

function effortOptionRank(choice: Pick<SelectOptionChoice, "id" | "label">): number | null {
  return lookupEffortRank(choice.id) ?? lookupEffortRank(choice.label);
}

/**
 * Normalizes concrete reasoning choices to low -> high order.
 * Some ACP / Antigravity models advertise levels in descending order (high -> low).
 */
function normalizeEffortOrder(
  choices: ReadonlyArray<SelectOptionChoice>,
): ReadonlyArray<SelectOptionChoice> {
  if (choices.length <= 1) return choices;

  if (choices.every((choice) => PURE_INTEGER_REGEX.test(choice.id.trim()))) {
    return [...choices].sort((left, right) => Number(left.id.trim()) - Number(right.id.trim()));
  }

  const ranked = choices.map((choice, index) => ({
    choice,
    index,
    rank: effortOptionRank(choice),
  }));

  if (ranked.every((entry) => entry.rank !== null)) {
    return [...ranked]
      .sort((left, right) => left.rank! - right.rank! || left.index - right.index)
      .map((entry) => entry.choice);
  }

  const known = ranked.filter((entry) => entry.rank !== null);
  if (known.length >= 2 && known[0]!.rank! > known[known.length - 1]!.rank!) {
    return [...choices].reverse();
  }
  return choices;
}

function findReasoningDescriptor(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ProviderOptionDescriptor | null {
  const select = descriptors.find(isReasoningSelect);
  if (select) return select;
  return (
    descriptors.find(
      (descriptor) => descriptor.type === "boolean" && isReasoningControl(descriptor),
    ) ?? null
  );
}

function replaceOrAppendOption(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  nextOption: ProviderOptionSelection,
): ReadonlyArray<ProviderOptionSelection> {
  const existing = options ?? [];
  let replaced = false;
  const next: ProviderOptionSelection[] = [];
  for (const option of existing) {
    if (option.id === nextOption.id) {
      if (!replaced) {
        next.push(nextOption);
        replaced = true;
      }
      continue;
    }
    next.push(option);
  }
  if (!replaced) {
    next.push(nextOption);
  }
  return next;
}

function resolveDefaultConcreteIndex(
  descriptor: SelectOptionDescriptor,
  ordered: ReadonlyArray<SelectOptionChoice>,
): number {
  const flaggedDefault = descriptor.options.find(
    (option) => option.isDefault && !isDefaultPlaceholderOption(option.id),
  );
  if (flaggedDefault) {
    const idx = ordered.findIndex((choice) => choice.id === flaggedDefault.id);
    if (idx >= 0) return idx;
  }

  if (
    typeof descriptor.currentValue === "string" &&
    !isDefaultPlaceholderOption(descriptor.currentValue)
  ) {
    const idx = ordered.findIndex((choice) => choice.id === descriptor.currentValue);
    if (idx >= 0) return idx;
  }

  const mediumIndex = ordered.findIndex((choice) => effortOptionRank(choice) === MEDIUM_RANK);
  if (mediumIndex >= 0) return mediumIndex;

  return Math.floor((ordered.length - 1) / 2);
}

export function applyModelPresetEffortDelta(input: {
  readonly modelSelection: ModelSelection;
  readonly capabilities: ModelCapabilities | null | undefined;
  readonly effortDelta: number;
}): ModelPresetEffortAdjustment {
  const delta = Number.isFinite(input.effortDelta) ? Math.trunc(input.effortDelta) : 0;
  const modifier = formatModelPresetEffortModifier(delta);
  const descriptors = input.capabilities?.optionDescriptors ?? [];
  const descriptor = findReasoningDescriptor(descriptors);

  if (!descriptor) {
    return {
      modelSelection: input.modelSelection,
      effortDelta: delta,
      modifier,
      supported: false,
      changed: false,
      clamped: false,
      clampedBound: null,
      baseLabel: null,
      effectiveLabel: null,
      descriptorId: null,
    };
  }

  if (descriptor.type === "boolean") {
    const explicit = input.modelSelection.options?.find((option) => option.id === descriptor.id);
    const currentValue =
      typeof explicit?.value === "boolean" ? explicit.value : descriptor.currentValue === true;
    const baseIndex = currentValue ? 1 : 0;
    const rawIndex = baseIndex + delta;
    const targetIndex = Math.max(0, Math.min(1, rawIndex));
    const targetValue = targetIndex === 1;
    const clamped = rawIndex !== targetIndex;
    const clampedBound = rawIndex > 1 ? "max" : rawIndex < 0 ? "min" : null;
    const labelFor = (value: boolean) => `${descriptor.label} ${value ? "On" : "Off"}`;
    const baseLabel = labelFor(currentValue);
    const effectiveLabel = labelFor(targetValue);

    if (delta === 0) {
      return {
        modelSelection: input.modelSelection,
        effortDelta: 0,
        modifier: "",
        supported: true,
        changed: false,
        clamped: false,
        clampedBound: null,
        baseLabel,
        effectiveLabel: baseLabel,
        descriptorId: descriptor.id,
      };
    }

    return {
      modelSelection: {
        ...input.modelSelection,
        options: replaceOrAppendOption(input.modelSelection.options, {
          id: descriptor.id,
          value: targetValue,
        }),
      },
      effortDelta: delta,
      modifier,
      supported: true,
      changed: targetValue !== currentValue,
      clamped,
      clampedBound,
      baseLabel,
      effectiveLabel,
      descriptorId: descriptor.id,
    };
  }

  const selectable = selectableProviderOptionChoices(descriptor);
  const concrete = selectable.filter((choice) => !isDefaultPlaceholderOption(choice.id));
  if (concrete.length === 0) {
    return {
      modelSelection: input.modelSelection,
      effortDelta: delta,
      modifier,
      supported: false,
      changed: false,
      clamped: false,
      clampedBound: null,
      baseLabel: null,
      effectiveLabel: null,
      descriptorId: descriptor.id,
    };
  }

  const ordered = normalizeEffortOrder(concrete);
  const normalizedOptions = withLegacyUltracodeEffort(descriptors, input.modelSelection.options);
  const explicitRaw = normalizedOptions?.find((option) => option.id === descriptor.id)?.value;
  const explicitIndex =
    typeof explicitRaw === "string" && !isDefaultPlaceholderOption(explicitRaw)
      ? ordered.findIndex((choice) => choice.id === explicitRaw)
      : -1;
  const baseIndex =
    explicitIndex >= 0 ? explicitIndex : resolveDefaultConcreteIndex(descriptor, ordered);
  const baseChoice = ordered[baseIndex]!;
  const baseLabel = baseChoice.label || getProviderOptionCurrentLabel(descriptor) || baseChoice.id;

  if (delta === 0) {
    return {
      modelSelection: input.modelSelection,
      effortDelta: 0,
      modifier: "",
      supported: true,
      changed: false,
      clamped: false,
      clampedBound: null,
      baseLabel,
      effectiveLabel: baseLabel,
      descriptorId: descriptor.id,
    };
  }

  const rawIndex = baseIndex + delta;
  const targetIndex = Math.max(0, Math.min(ordered.length - 1, rawIndex));
  const targetChoice = ordered[targetIndex]!;
  const clamped = rawIndex !== targetIndex;
  const clampedBound = rawIndex > ordered.length - 1 ? "max" : rawIndex < 0 ? "min" : null;
  const effectiveLabel = targetChoice.label || targetChoice.id;

  return {
    modelSelection: {
      ...input.modelSelection,
      options: replaceOrAppendOption(normalizedOptions, {
        id: descriptor.id,
        value: targetChoice.id,
      }),
    },
    effortDelta: delta,
    modifier,
    supported: true,
    changed: targetIndex !== baseIndex,
    clamped,
    clampedBound,
    baseLabel,
    effectiveLabel,
    descriptorId: descriptor.id,
  };
}
