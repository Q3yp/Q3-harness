import { MODEL_PRESET_NAME_CHAR_CLASS, type ModelPreset } from "@t3tools/contracts/settings";

export {
  applyModelPresetEffortDelta,
  type ModelPresetEffortAdjustment,
} from "./modelPresetEffort.ts";

const TRAILING_EFFORT_MODIFIER_SPLIT_PATTERN = /^(.+?)([+-]+)$/u;
const HOMOGENEOUS_EFFORT_MODIFIER_PATTERN = /^(?:\++|-+)$/u;
const TRAILING_MODIFIER_CHAR_PATTERN = /[+-]$/u;

export function hasTrailingModelPresetEffortModifier(name: string): boolean {
  return TRAILING_MODIFIER_CHAR_PATTERN.test(name.trim());
}

export function formatModelSwitchPresetToken(name: string, modifier = ""): string {
  return `@${name}${modifier}`;
}

export function formatSubagentPresetToken(name: string, modifier = ""): string {
  return `^${name}${modifier}`;
}

interface ParsedModelPresetToken {
  readonly baseNameLower: string;
  readonly modifier: string;
  readonly effortDelta: number;
}

interface ResolvedModelPresetReference {
  readonly preset: ModelPreset;
  readonly modifier: string;
  readonly effortDelta: number;
}

/**
 * Matches a preset token against known lowercase preset names.
 * Exact matches win first (preserving hyphenated and legacy names ending in `+`/`-`);
 * otherwise a trailing homogeneous `+` or `-` suffix is parsed as an effort delta.
 * Mixed `+`/`-` suffixes (e.g. `neon+-`) are rejected to avoid ambiguity.
 */
function parseModelPresetTokenWithKnownNames(
  rawToken: string,
  knownPresetNamesLower: ReadonlySet<string>,
): ParsedModelPresetToken | null {
  const normalized = rawToken.trim().toLowerCase();
  if (normalized.length === 0 || knownPresetNamesLower.size === 0) return null;

  if (knownPresetNamesLower.has(normalized)) {
    return { baseNameLower: normalized, modifier: "", effortDelta: 0 };
  }

  const split = TRAILING_EFFORT_MODIFIER_SPLIT_PATTERN.exec(normalized);
  if (!split) return null;
  const rawModifier = split[2] ?? "";
  if (!HOMOGENEOUS_EFFORT_MODIFIER_PATTERN.test(rawModifier)) return null;

  const sign = rawModifier[0] === "+" ? 1 : -1;
  // Try the shortest suffix first so legacy presets ending in `+`/`-` still compose cleanly.
  for (let count = 1; count <= rawModifier.length; count += 1) {
    const baseCandidate = normalized.slice(0, normalized.length - count);
    if (baseCandidate.length === 0) break;
    if (knownPresetNamesLower.has(baseCandidate)) {
      const modifier = rawModifier.slice(rawModifier.length - count);
      return {
        baseNameLower: baseCandidate,
        modifier,
        effortDelta: sign * count,
      };
    }
  }
  return null;
}

export function isKnownModelPresetToken(
  rawToken: string,
  knownPresetNamesLower: ReadonlySet<string>,
): boolean {
  return parseModelPresetTokenWithKnownNames(rawToken, knownPresetNamesLower) !== null;
}

function buildKnownModelPresetNameSet(presets: ReadonlyArray<ModelPreset>): ReadonlySet<string> {
  return new Set(presets.map((preset) => preset.name.toLowerCase()));
}

export function resolveModelPresetReference(
  rawToken: string,
  presets: ReadonlyArray<ModelPreset>,
): ResolvedModelPresetReference | null {
  if (presets.length === 0) return null;
  const parsed = parseModelPresetTokenWithKnownNames(
    rawToken,
    buildKnownModelPresetNameSet(presets),
  );
  if (!parsed) return null;
  const preset = presets.find((candidate) => candidate.name.toLowerCase() === parsed.baseNameLower);
  if (!preset) return null;
  return {
    preset,
    modifier: parsed.modifier,
    effortDelta: parsed.effortDelta,
  };
}

interface RankedComposerModelPreset<T> {
  readonly item: T;
  readonly modifier: string;
  readonly effortDelta: number;
}

function scorePresetQueryMatch(
  info: { readonly name: string; readonly searchText: string },
  queryLower: string,
): number | null {
  const tokens = queryLower.split(/[\s:/-]+/u).filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  const nameLower = info.name.toLowerCase();
  const haystack = `${nameLower} ${info.searchText.toLowerCase()}`;
  if (!tokens.every((token) => haystack.includes(token))) return null;

  if (nameLower === queryLower) return 100;
  if (nameLower.startsWith(queryLower)) return 80;
  if (nameLower.includes(queryLower)) return 60;
  if (tokens.every((token) => nameLower.includes(token))) return 40;
  return 10;
}

export function rankComposerModelPresets<T>(
  presets: ReadonlyArray<T>,
  query: string,
  describe: (preset: T) => { readonly name: string; readonly searchText: string },
  limit = 8,
): RankedComposerModelPreset<T>[] {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length === 0) {
    return presets.slice(0, limit).map((item) => ({ item, modifier: "", effortDelta: 0 }));
  }

  const described = presets.map((item, index) => {
    const info = describe(item);
    return { item, index, info, nameLower: info.name.toLowerCase() };
  });

  const split = TRAILING_EFFORT_MODIFIER_SPLIT_PATTERN.exec(trimmed);
  if (!split) {
    const scored: Array<{ readonly item: T; readonly score: number; readonly index: number }> = [];
    for (const entry of described) {
      const score = scorePresetQueryMatch(entry.info, trimmed);
      if (score !== null) scored.push({ item: entry.item, score, index: entry.index });
    }
    return scored
      .sort((left, right) => right.score - left.score || left.index - right.index)
      .slice(0, limit)
      .map((entry) => ({ item: entry.item, modifier: "", effortDelta: 0 }));
  }

  const rawPrefix = split[1] ?? "";
  const rawModifier = split[2] ?? "";
  const bestByIndex = new Map<
    number,
    {
      readonly item: T;
      readonly modifier: string;
      readonly effortDelta: number;
      readonly score: number;
      readonly index: number;
    }
  >();

  const recordCandidate = (
    entry: (typeof described)[number],
    modifier: string,
    effortDelta: number,
    score: number,
  ) => {
    const current = bestByIndex.get(entry.index);
    if (!current || score > current.score) {
      bestByIndex.set(entry.index, {
        item: entry.item,
        modifier,
        effortDelta,
        score,
        index: entry.index,
      });
    }
  };

  // Literal prefix/exact matches keep no modifier so typing `@claude-` still completes `claude-opus`.
  for (const entry of described) {
    if (entry.nameLower === trimmed) {
      recordCandidate(entry, "", 0, 110);
    } else if (entry.nameLower.startsWith(trimmed)) {
      recordCandidate(entry, "", 0, 90);
    }
  }

  if (HOMOGENEOUS_EFFORT_MODIFIER_PATTERN.test(rawModifier)) {
    const sign = rawModifier[0] === "+" ? 1 : -1;
    // Handle legacy presets whose name ends with `+` or `-` (e.g. `c++` queried as `c+++`).
    for (let count = 1; count < rawModifier.length; count += 1) {
      const legacyBase = trimmed.slice(0, trimmed.length - count);
      const modifier = rawModifier.slice(rawModifier.length - count);
      for (const entry of described) {
        if (bestByIndex.has(entry.index)) continue;
        if (entry.nameLower === legacyBase) {
          recordCandidate(entry, modifier, sign * count, 105);
        }
      }
    }

    const delta = sign * rawModifier.length;
    for (const entry of described) {
      if (bestByIndex.has(entry.index)) continue;
      const score = scorePresetQueryMatch(entry.info, rawPrefix);
      if (score !== null) {
        recordCandidate(entry, rawModifier, delta, score);
      }
    }
  }

  return [...bestByIndex.values()]
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, limit)
    .map(({ item, modifier, effortDelta }) => ({ item, modifier, effortDelta }));
}

export interface LeadingSubagentPresetMatch {
  readonly presetName: string;
  readonly source: string;
  readonly start: number;
  readonly end: number;
  readonly remainder: string;
}

const LEADING_SUBAGENT_TOKEN_PATTERN = new RegExp(
  `^([ \\t]*)\\^(${MODEL_PRESET_NAME_CHAR_CLASS})`,
  "u",
);

/**
 * Matches a leading `^<presetName>` at the very start of the prompt.
 * Mid-sentence `^` is intentionally ignored so subagent prompts stay unambiguous.
 */
export function matchLeadingSubagentPresetToken(
  text: string,
  options: { readonly allowEndOfText?: boolean } = {},
): LeadingSubagentPresetMatch | null {
  const match = LEADING_SUBAGENT_TOKEN_PATTERN.exec(text);
  if (!match) return null;
  const leadingSpaces = match[1] ?? "";
  const rawName = match[2] ?? "";
  if (rawName.length === 0) return null;
  const start = leadingSpaces.length;
  const end = start + 1 + rawName.length;
  const nextChar = text[end];
  const boundaryOk =
    nextChar === undefined ? options.allowEndOfText === true : /\s/u.test(nextChar);
  if (!boundaryOk) return null;
  return {
    presetName: rawName,
    source: text.slice(start, end),
    start,
    end,
    remainder: text.slice(end),
  };
}

interface InlineModelSwitchPresetMatch {
  readonly rawToken: string;
  readonly parsed: ParsedModelPresetToken;
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

const INLINE_AT_TOKEN_PATTERN = new RegExp(`(^|\\s)@(${MODEL_PRESET_NAME_CHAR_CLASS})`, "gu");

function collectInlineModelSwitchPresets(
  text: string,
  knownPresetNamesLower: ReadonlySet<string>,
  options: { readonly allowEndOfText?: boolean } = {},
): ReadonlyArray<InlineModelSwitchPresetMatch> {
  if (knownPresetNamesLower.size === 0 || !text.includes("@")) return [];
  const matches: InlineModelSwitchPresetMatch[] = [];
  for (const match of text.matchAll(INLINE_AT_TOKEN_PATTERN)) {
    const prefix = match[1] ?? "";
    const rawName = match[2] ?? "";
    const start = (match.index ?? 0) + prefix.length;
    const end = start + 1 + rawName.length;
    const nextChar = text[end];
    const boundaryOk =
      nextChar === undefined ? options.allowEndOfText === true : /\s/u.test(nextChar);
    if (!boundaryOk) continue;
    const parsed = parseModelPresetTokenWithKnownNames(rawName, knownPresetNamesLower);
    if (!parsed) continue;
    matches.push({
      rawToken: rawName,
      parsed,
      source: text.slice(start, end),
      start,
      end,
    });
  }
  return matches;
}

export type ResolvedComposerPromptModelPresets =
  | { readonly kind: "none" }
  | {
      readonly kind: "subagent";
      readonly preset: ModelPreset;
      readonly modifier: string;
      readonly effortDelta: number;
      readonly taskText: string;
      readonly source: string;
    }
  | {
      readonly kind: "model-switch";
      readonly preset: ModelPreset;
      readonly modifier: string;
      readonly effortDelta: number;
      readonly cleanedPrompt: string;
      readonly sources: ReadonlyArray<string>;
    };

function stripInlineRanges(
  text: string,
  ranges: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): string {
  if (ranges.length === 0) return text;
  let result = text;
  for (let index = ranges.length - 1; index >= 0; index -= 1) {
    const range = ranges[index]!;
    let start = range.start;
    let end = range.end;
    const before = start > 0 ? result[start - 1] : undefined;
    const after = end < result.length ? result[end] : undefined;
    if (after === " " || after === "\t") {
      end += 1;
    } else if (before === " " || before === "\t") {
      start -= 1;
    }
    result = result.slice(0, start) + result.slice(end);
  }
  return result.trim();
}

/**
 * Resolves send-time `@preset[+/-]` model switches and leading `^preset[+/-] message` subagent commands.
 */
export function resolveComposerPromptModelPresets(
  prompt: string,
  presets: ReadonlyArray<ModelPreset>,
): ResolvedComposerPromptModelPresets {
  if (presets.length === 0) return { kind: "none" };
  const known = buildKnownModelPresetNameSet(presets);

  const subagent = matchLeadingSubagentPresetToken(prompt, { allowEndOfText: true });
  if (subagent !== null) {
    const resolved = resolveModelPresetReference(subagent.presetName, presets);
    if (resolved !== null) {
      return {
        kind: "subagent",
        preset: resolved.preset,
        modifier: resolved.modifier,
        effortDelta: resolved.effortDelta,
        taskText: subagent.remainder.trim(),
        source: subagent.source,
      };
    }
  }

  const inlineSwitches = collectInlineModelSwitchPresets(prompt, known, { allowEndOfText: true });
  if (inlineSwitches.length > 0) {
    const last = inlineSwitches[inlineSwitches.length - 1]!;
    const preset = presets.find(
      (candidate) => candidate.name.toLowerCase() === last.parsed.baseNameLower,
    );
    if (preset !== undefined) {
      return {
        kind: "model-switch",
        preset,
        modifier: last.parsed.modifier,
        effortDelta: last.parsed.effortDelta,
        cleanedPrompt: stripInlineRanges(prompt, inlineSwitches),
        sources: inlineSwitches.map((item) => item.source),
      };
    }
  }

  return { kind: "none" };
}
