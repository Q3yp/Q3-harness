import type { ModelCapabilities } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelPreset } from "@t3tools/contracts/settings";
import { DEFAULT_VARIANT_CHOICE_ID } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import {
  applyModelPresetEffortDelta,
  formatModelSwitchPresetToken,
  formatSubagentPresetToken,
  hasTrailingModelPresetEffortModifier,
  isKnownModelPresetToken,
  rankComposerModelPresets,
  resolveComposerPromptModelPresets,
  resolveModelPresetReference,
} from "./composerModelPresets.ts";

function preset(name: string, options?: ModelSelection["options"]): ModelPreset {
  return {
    name,
    modelSelection: {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-opus-4-6",
      ...(options ? { options } : {}),
    },
  };
}

describe("composerModelPresets modifier parsing", () => {
  const presets = [
    preset("neon"),
    preset("astra"),
    preset("claude-opus"),
    preset("c++"),
    preset("legacy-"),
  ];
  const knownNames = new Set(presets.map((entry) => entry.name.toLowerCase()));

  it("prioritizes exact matches before stripping trailing + or - modifiers", () => {
    expect(resolveModelPresetReference("c++", presets)).toEqual({
      preset: presets[3],
      modifier: "",
      effortDelta: 0,
    });
    expect(resolveModelPresetReference("legacy-", presets)).toEqual({
      preset: presets[4],
      modifier: "",
      effortDelta: 0,
    });
    expect(resolveModelPresetReference("claude-opus", presets)).toEqual({
      preset: presets[2],
      modifier: "",
      effortDelta: 0,
    });
  });

  it("parses homogeneous trailing + / - modifiers on plain, hyphenated, and legacy names", () => {
    expect(resolveModelPresetReference("neon+", presets)).toEqual({
      preset: presets[0],
      modifier: "+",
      effortDelta: 1,
    });
    expect(resolveModelPresetReference("neon++", presets)).toEqual({
      preset: presets[0],
      modifier: "++",
      effortDelta: 2,
    });
    expect(resolveModelPresetReference("astra--", presets)).toEqual({
      preset: presets[1],
      modifier: "--",
      effortDelta: -2,
    });
    expect(resolveModelPresetReference("claude-opus-", presets)).toEqual({
      preset: presets[2],
      modifier: "-",
      effortDelta: -1,
    });
    expect(resolveModelPresetReference("claude-opus+", presets)).toEqual({
      preset: presets[2],
      modifier: "+",
      effortDelta: 1,
    });
    expect(resolveModelPresetReference("c+++", presets)).toEqual({
      preset: presets[3],
      modifier: "+",
      effortDelta: 1,
    });
  });

  it("rejects mixed + / - modifiers and unknown bases", () => {
    expect(resolveModelPresetReference("neon+-", presets)).toBeNull();
    expect(resolveModelPresetReference("neon-+", presets)).toBeNull();
    expect(resolveModelPresetReference("neon++-", presets)).toBeNull();
    expect(resolveModelPresetReference("claude-opus-+", presets)).toBeNull();
    expect(resolveModelPresetReference("+", presets)).toBeNull();
    expect(resolveModelPresetReference("-", presets)).toBeNull();
    expect(isKnownModelPresetToken("neon+-", knownNames)).toBe(false);
    expect(isKnownModelPresetToken("claude-opus-", knownNames)).toBe(true);
    expect(hasTrailingModelPresetEffortModifier("neon+")).toBe(true);
    expect(hasTrailingModelPresetEffortModifier("claude-opus-")).toBe(true);
    expect(hasTrailingModelPresetEffortModifier("claude-opus")).toBe(false);
  });

  it("resolves send-time @preset+ and ^preset-- prompts cleanly", () => {
    const subagent = resolveComposerPromptModelPresets("^astra-- check tests", presets);
    expect(subagent).toEqual({
      kind: "subagent",
      preset: presets[1],
      modifier: "--",
      effortDelta: -2,
      taskText: "check tests",
      source: "^astra--",
    });

    const switched = resolveComposerPromptModelPresets("please @claude-opus- review", presets);
    expect(switched).toEqual({
      kind: "model-switch",
      preset: presets[2],
      modifier: "-",
      effortDelta: -1,
      cleanedPrompt: "please review",
      sources: ["@claude-opus-"],
    });

    expect(resolveComposerPromptModelPresets("@neon+- hello", presets)).toEqual({ kind: "none" });
    expect(formatModelSwitchPresetToken("neon", "++")).toBe("@neon++");
    expect(formatSubagentPresetToken("astra", "-")).toBe("^astra-");
  });

  it("ranks autocomplete queries with modifiers while keeping hyphenated prefix completion", () => {
    const describe = (entry: ModelPreset) => ({ name: entry.name, searchText: entry.name });

    expect(
      rankComposerModelPresets(presets, "ne+", describe).map((entry) => ({
        name: entry.item.name,
        modifier: entry.modifier,
        effortDelta: entry.effortDelta,
      })),
    ).toEqual([{ name: "neon", modifier: "+", effortDelta: 1 }]);

    // Mid-typing a hyphenated preset name keeps modifier empty so Tab/Enter completes `claude-opus`.
    expect(
      rankComposerModelPresets([presets[2]!], "claude-", describe).map((entry) => ({
        name: entry.item.name,
        modifier: entry.modifier,
        effortDelta: entry.effortDelta,
      })),
    ).toEqual([{ name: "claude-opus", modifier: "", effortDelta: 0 }]);

    // Once the full hyphenated name is followed by `-`, treat `-` as an effort modifier.
    expect(
      rankComposerModelPresets([presets[2]!], "claude-opus-", describe).map((entry) => ({
        name: entry.item.name,
        modifier: entry.modifier,
        effortDelta: entry.effortDelta,
      })),
    ).toEqual([{ name: "claude-opus", modifier: "-", effortDelta: -1 }]);

    // Mixed +- queries return no matches.
    expect(rankComposerModelPresets(presets, "neon+-", describe)).toEqual([]);
  });
});

describe("applyModelPresetEffortDelta", () => {
  const claudeOpusCaps: ModelCapabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Effort",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High", isDefault: true },
          { id: "xhigh", label: "Extra High" },
          { id: "max", label: "Max" },
          { id: "ultrathink", label: "Ultrathink" },
        ],
        promptInjectedValues: ["ultrathink"],
        currentValue: "high",
      },
      { id: "fastMode", label: "Fast", type: "boolean", currentValue: false },
    ],
  };

  it("steps and strictly clamps without wraparound, excluding prompt-injected ultrathink and preserving other options", () => {
    const baseSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-opus-4-6",
      options: [
        { id: "effort", value: "high" },
        { id: "fastMode", value: true },
      ],
    };
    const originalSnapshot = structuredClone(baseSelection);

    const plusTwo = applyModelPresetEffortDelta({
      modelSelection: baseSelection,
      capabilities: claudeOpusCaps,
      effortDelta: 2,
    });
    expect(plusTwo.modelSelection.options).toEqual([
      { id: "effort", value: "max" },
      { id: "fastMode", value: true },
    ]);
    expect(plusTwo.clamped).toBe(false);
    expect(plusTwo.effectiveLabel).toBe("Max");

    const plusFive = applyModelPresetEffortDelta({
      modelSelection: baseSelection,
      capabilities: claudeOpusCaps,
      effortDelta: 5,
    });
    expect(plusFive.modelSelection.options).toEqual([
      { id: "effort", value: "max" },
      { id: "fastMode", value: true },
    ]);
    expect(plusFive.clamped).toBe(true);
    expect(plusFive.clampedBound).toBe("max");

    const minusFive = applyModelPresetEffortDelta({
      modelSelection: baseSelection,
      capabilities: claudeOpusCaps,
      effortDelta: -5,
    });
    expect(minusFive.modelSelection.options).toEqual([
      { id: "effort", value: "low" },
      { id: "fastMode", value: true },
    ]);
    expect(minusFive.clamped).toBe(true);
    expect(minusFive.clampedBound).toBe("min");

    // Never mutates the saved preset selection.
    expect(baseSelection).toEqual(originalSnapshot);
  });

  it("normalizes descending ACP / Antigravity effort lists so + always raises effort and - lowers it", () => {
    const reversedCaps: ModelCapabilities = {
      optionDescriptors: [
        {
          id: "thinking_level",
          label: "Thinking Level",
          type: "select",
          role: "reasoning",
          options: [
            { id: "high", label: "High" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "low", label: "Low" },
          ],
          currentValue: "medium",
        },
      ],
    };
    const baseSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-3-pro",
      options: [{ id: "thinking_level", value: "medium" }],
    };

    const up = applyModelPresetEffortDelta({
      modelSelection: baseSelection,
      capabilities: reversedCaps,
      effortDelta: 1,
    });
    expect(up.modelSelection.options).toEqual([{ id: "thinking_level", value: "high" }]);

    const down = applyModelPresetEffortDelta({
      modelSelection: baseSelection,
      capabilities: reversedCaps,
      effortDelta: -1,
    });
    expect(down.modelSelection.options).toEqual([{ id: "thinking_level", value: "low" }]);
  });

  it("steps from the actual default level for t3:default / default / auto placeholders", () => {
    const openCodeCaps: ModelCapabilities = {
      optionDescriptors: [
        {
          id: "variant",
          label: "Reasoning",
          type: "select",
          options: [
            { id: DEFAULT_VARIANT_CHOICE_ID, label: "Default" },
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
          currentValue: DEFAULT_VARIANT_CHOICE_ID,
        },
      ],
    };
    const openCodeSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("opencode"),
      model: "openai/gpt-5",
      options: [{ id: "variant", value: DEFAULT_VARIANT_CHOICE_ID }],
    };

    expect(
      applyModelPresetEffortDelta({
        modelSelection: openCodeSelection,
        capabilities: openCodeCaps,
        effortDelta: 1,
      }).modelSelection.options,
    ).toEqual([{ id: "variant", value: "high" }]);

    expect(
      applyModelPresetEffortDelta({
        modelSelection: openCodeSelection,
        capabilities: openCodeCaps,
        effortDelta: -1,
      }).modelSelection.options,
    ).toEqual([{ id: "variant", value: "low" }]);

    const autoCaps: ModelCapabilities = {
      optionDescriptors: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          role: "reasoning",
          options: [
            { id: "auto", label: "Auto" },
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
            { id: "max", label: "Max" },
          ],
          currentValue: "xhigh",
        },
      ],
    };
    const autoSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("fx"),
      model: "anthropic/claude-opus-5.5",
      options: [{ id: "effort", value: "auto" }],
    };
    expect(
      applyModelPresetEffortDelta({
        modelSelection: autoSelection,
        capabilities: autoCaps,
        effortDelta: 1,
      }).modelSelection.options,
    ).toEqual([{ id: "effort", value: "max" }]);
  });

  it("handles boolean thinking toggles (+ on, - off) with clamping", () => {
    const haikuCaps: ModelCapabilities = {
      optionDescriptors: [
        { id: "thinking", label: "Thinking", type: "boolean", currentValue: false },
      ],
    };
    const baseSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-haiku-4-5",
      options: [{ id: "thinking", value: false }],
    };

    const turnedOn = applyModelPresetEffortDelta({
      modelSelection: baseSelection,
      capabilities: haikuCaps,
      effortDelta: 1,
    });
    expect(turnedOn.modelSelection.options).toEqual([{ id: "thinking", value: true }]);
    expect(turnedOn.clamped).toBe(false);
    expect(turnedOn.effectiveLabel).toBe("Thinking On");

    const clampedOn = applyModelPresetEffortDelta({
      modelSelection: baseSelection,
      capabilities: haikuCaps,
      effortDelta: 2,
    });
    expect(clampedOn.modelSelection.options).toEqual([{ id: "thinking", value: true }]);
    expect(clampedOn.clamped).toBe(true);
    expect(clampedOn.clampedBound).toBe("max");

    const clampedOff = applyModelPresetEffortDelta({
      modelSelection: baseSelection,
      capabilities: haikuCaps,
      effortDelta: -1,
    });
    expect(clampedOff.modelSelection.options).toEqual([{ id: "thinking", value: false }]);
    expect(clampedOff.clamped).toBe(true);
    expect(clampedOff.clampedBound).toBe("min");
  });

  it("silently preserves preset selection when capabilities are missing or have no reasoning option", () => {
    const baseSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "unprobed-model",
      options: [{ id: "fastMode", value: true }],
    };

    const unprobed = applyModelPresetEffortDelta({
      modelSelection: baseSelection,
      capabilities: null,
      effortDelta: 2,
    });
    expect(unprobed.supported).toBe(false);
    expect(unprobed.modelSelection).toBe(baseSelection);

    const noReasoning = applyModelPresetEffortDelta({
      modelSelection: baseSelection,
      capabilities: {
        optionDescriptors: [
          { id: "fastMode", label: "Fast", type: "boolean", currentValue: false },
        ],
      },
      effortDelta: -1,
    });
    expect(noReasoning.supported).toBe(false);
    expect(noReasoning.modelSelection).toBe(baseSelection);
  });
});
