import type { CSSProperties } from "react";
import { useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { resolveModelPresetReference } from "@t3tools/client-runtime/composer-model-presets";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { GitBranchIcon } from "lucide-react";

import { describeModelPreset } from "~/modelPresets";
import { brandProviderInstanceEntries, deriveProviderInstanceEntries } from "~/providerInstances";
import { serverEnvironment } from "~/state/server";
import { contextChipAccentWithHueOf } from "~/themePalette";
import { ContextChip, ContextChipLabel } from "../ContextChip";
import { ContextChipPopover } from "../contextChipParts";
import { ProviderInstanceIcon, providerLogoColor } from "./ProviderInstanceIcon";

interface ModelPresetChipPresentation {
  readonly name: string;
  readonly modifier: string;
  readonly displayName: string;
  readonly summaryLabel: string;
  readonly providerLabel: string;
  readonly driverKind: ProviderDriverKind | null;
  readonly providerDisplayName: string;
  readonly acpRegistryAgentId: string | undefined;
  readonly acpRegistryIconUrl: string | undefined;
  readonly effortDelta: number;
  readonly effortSupported: boolean;
  readonly effortClampedBound: "min" | "max" | null;
  readonly baseEffortLabel: string | null;
  readonly effectiveEffortLabel: string | null;
}

function presentationsEqual(left: ModelPresetChipPresentation, right: ModelPresetChipPresentation) {
  return (
    left.name === right.name &&
    left.modifier === right.modifier &&
    left.displayName === right.displayName &&
    left.summaryLabel === right.summaryLabel &&
    left.providerLabel === right.providerLabel &&
    left.driverKind === right.driverKind &&
    left.providerDisplayName === right.providerDisplayName &&
    left.acpRegistryAgentId === right.acpRegistryAgentId &&
    left.acpRegistryIconUrl === right.acpRegistryIconUrl &&
    left.effortDelta === right.effortDelta &&
    left.effortSupported === right.effortSupported &&
    left.effortClampedBound === right.effortClampedBound &&
    left.baseEffortLabel === right.baseEffortLabel &&
    left.effectiveEffortLabel === right.effectiveEffortLabel
  );
}

const modelPresetChipPresentationAtom = Atom.family((key: string) =>
  Atom.make((get): ModelPresetChipPresentation | null => {
    const [environmentId, presetToken] = key.split("\u0000") as [string, string];
    if (!environmentId || !presetToken) return null;
    const config = get(serverEnvironment.configValueAtom(environmentId as EnvironmentId));
    if (!config) return null;
    const resolved = resolveModelPresetReference(presetToken, config.settings.modelPresets);
    if (!resolved) return null;
    const { preset, modifier, effortDelta } = resolved;
    const provider = config.providers.find(
      (candidate) => candidate.instanceId === preset.modelSelection.instanceId,
    );
    const entries = provider
      ? brandProviderInstanceEntries(deriveProviderInstanceEntries([provider]), config.settings)
      : [];
    const display = describeModelPreset(preset, entries, effortDelta);
    const next: ModelPresetChipPresentation = {
      name: preset.name,
      modifier,
      displayName: `${preset.name}${modifier}`,
      summaryLabel: display.summaryLabel,
      providerLabel: display.providerLabel,
      driverKind: display.driverKind,
      providerDisplayName: display.providerDisplayName,
      acpRegistryAgentId: display.acpRegistryAgentId,
      acpRegistryIconUrl: display.acpRegistryIconUrl,
      effortDelta,
      effortSupported: display.effortAdjustment.supported,
      effortClampedBound: display.effortAdjustment.clampedBound,
      baseEffortLabel: display.effortAdjustment.baseLabel,
      effectiveEffortLabel: display.effortAdjustment.effectiveLabel,
    };
    const previous = Option.getOrNull(get.self<ModelPresetChipPresentation | null>());
    return previous && presentationsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("model-preset-chip-presentation")),
);

export const modelPresetNamesAtom = Atom.family((environmentId: string) =>
  Atom.make((get): ReadonlySet<string> => {
    const config = environmentId
      ? get(serverEnvironment.configValueAtom(environmentId as EnvironmentId))
      : null;
    const next = new Set(
      (config?.settings.modelPresets ?? []).map((preset) => preset.name.toLowerCase()),
    );
    const previous = Option.getOrNull(get.self<ReadonlySet<string>>());
    return previous && previous.size === next.size && [...next].every((key) => previous.has(key))
      ? previous
      : next;
  }).pipe(Atom.withLabel("model-preset-names")),
);

function logoAccent(driverKind: ProviderDriverKind | null): string | undefined {
  if (!driverKind) return undefined;
  const color = providerLogoColor(driverKind);
  return (color && contextChipAccentWithHueOf("model", color)) || undefined;
}

function ModelPresetChipIcons(props: {
  readonly presentation: ModelPresetChipPresentation;
  readonly mode: "switch" | "subagent";
}) {
  return (
    <>
      {props.mode === "subagent" ? <GitBranchIcon aria-hidden="true" /> : null}
      {props.presentation.driverKind ? (
        <ProviderInstanceIcon
          driverKind={props.presentation.driverKind}
          displayName={props.presentation.providerDisplayName}
          acpRegistryAgentId={props.presentation.acpRegistryAgentId}
          acpRegistryIconUrl={props.presentation.acpRegistryIconUrl}
          className="z-auto"
          iconClassName="size-[1em]"
        />
      ) : null}
    </>
  );
}

/** Inert inline preset chip for collapsed composer previews (no nested button or popover). */
export function InertModelPresetChip(props: {
  environmentId: EnvironmentId | null;
  presetName: string;
  mode: "switch" | "subagent";
  source: string;
}) {
  const presentation = useAtomValue(
    modelPresetChipPresentationAtom(
      `${props.environmentId ?? ""}\u0000${props.presetName.toLowerCase()}`,
    ),
  );
  if (!presentation) return props.source;
  const accent = logoAccent(presentation.driverKind);
  return (
    <ContextChip
      kind="neutral"
      style={accent ? ({ "--context-chip-accent": accent } as CSSProperties) : undefined}
    >
      <ModelPresetChipIcons presentation={presentation} mode={props.mode} />
      <ContextChipLabel>{presentation.displayName}</ContextChipLabel>
    </ContextChip>
  );
}

export function ModelPresetChip(props: {
  environmentId: EnvironmentId | null;
  presetName: string;
  mode: "switch" | "subagent";
  source: string;
}) {
  const gt = useGT();
  const presentation = useAtomValue(
    modelPresetChipPresentationAtom(
      `${props.environmentId ?? ""}\u0000${props.presetName.toLowerCase()}`,
    ),
  );
  if (!presentation) return props.source;
  const accent = logoAccent(presentation.driverKind);
  const effortDetail = (() => {
    if (presentation.effortDelta === 0) return null;
    if (!presentation.effortSupported || !presentation.effectiveEffortLabel) {
      return gt`This model has no reasoning effort control; preset defaults apply.`;
    }
    if (presentation.effortClampedBound === "max") {
      return gt`Reasoning effort: ${{ level: presentation.effectiveEffortLabel }} (at highest)`;
    }
    if (presentation.effortClampedBound === "min") {
      return gt`Reasoning effort: ${{ level: presentation.effectiveEffortLabel }} (at lowest)`;
    }
    if (
      presentation.baseEffortLabel &&
      presentation.baseEffortLabel !== presentation.effectiveEffortLabel
    ) {
      return gt`Reasoning effort: ${{ from: presentation.baseEffortLabel }} → ${{ to: presentation.effectiveEffortLabel }}`;
    }
    return gt`Reasoning effort: ${{ level: presentation.effectiveEffortLabel }}`;
  })();
  return (
    <ContextChipPopover
      kind="neutral"
      accent={accent}
      icon={<ModelPresetChipIcons presentation={presentation} mode={props.mode} />}
      label={presentation.displayName}
      accessibleLabel={
        props.mode === "subagent"
          ? gt`Subagent preset ${{ label: presentation.displayName }}`
          : gt`Switch model preset ${{ label: presentation.displayName }}`
      }
      copyMarkdown={props.source}
    >
      <div className="space-y-1 p-2 text-sm">
        <p className="font-medium">{presentation.displayName}</p>
        <p className="text-muted-foreground">{presentation.summaryLabel}</p>
        {effortDetail ? <p className="text-xs text-foreground/85">{effortDetail}</p> : null}
        <p className="text-xs text-muted-foreground">
          {props.mode === "subagent"
            ? gt`Starts a subagent in this thread and reports back to the main agent.`
            : gt`Switches this thread's model when you send.`}
        </p>
        <p className="font-mono text-xs text-muted-foreground">{props.source}</p>
        <p className="font-mono text-xs text-muted-foreground">{presentation.providerLabel}</p>
      </div>
    </ContextChipPopover>
  );
}
