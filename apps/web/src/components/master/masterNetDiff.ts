import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  MasterChangeFileDiff,
  MasterChangeFileStatus,
  MasterChangeHistoryEntry,
} from "@t3tools/contracts/master";
import { applyPatch, createTwoFilesPatch, parsePatch, reversePatch } from "diff";

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/g, "\n");
}

function stripDiffPreamble(patch: string): string {
  const lines = normalizeNewlines(patch).split("\n");
  const start = lines.findIndex((line) => line.startsWith("--- "));
  return (start >= 0 ? lines.slice(start) : lines).join("\n").trimEnd();
}

function countPatchLines(patch: string): {
  readonly additions: number;
  readonly deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const line of normalizeNewlines(patch).split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

function applyNormalizedPatch(base: string, rawPatch: string, reverse: boolean): string | null {
  const normalizedPatch = normalizeNewlines(rawPatch);
  const parsed = parsePatch(normalizedPatch);
  if (parsed.length === 0) return null;

  let current = normalizeNewlines(base);
  const patches = reverse ? parsed.toReversed().map((item) => reversePatch(item)) : parsed;
  for (const patch of patches) {
    const exact = applyPatch(current, patch);
    if (exact !== false) {
      current = exact;
      continue;
    }
    const fuzzy = applyPatch(current, patch, { fuzzFactor: 2 });
    if (fuzzy === false) return null;
    current = fuzzy;
  }
  return current;
}

function hasPatchChanges(file: MasterChangeFileDiff): boolean {
  const counts = countPatchLines(file.patch);
  return counts.additions > 0 || counts.deletions > 0;
}

function buildFileDiff(
  relativePath: string,
  status: MasterChangeFileStatus,
  before: string | null,
  after: string | null,
): MasterChangeFileDiff | null {
  if (before === after) return null;
  const oldHeader = status === "added" ? "/dev/null" : relativePath;
  const newHeader = status === "deleted" ? "/dev/null" : relativePath;
  const patch = stripDiffPreamble(
    createTwoFilesPatch(oldHeader, newHeader, before ?? "", after ?? "", "", "", { context: 3 }),
  );
  const counts = countPatchLines(patch);
  if (counts.additions === 0 && counts.deletions === 0) return null;
  return {
    path: TrimmedNonEmptyString.make(relativePath),
    status,
    additions: NonNegativeInt.make(counts.additions),
    deletions: NonNegativeInt.make(counts.deletions),
    patch,
  };
}

interface WindowFileGroup {
  readonly key: string;
  readonly canonicalPath: string;
  readonly steps: ReadonlyArray<{
    readonly entryId: string;
    readonly file: MasterChangeFileDiff;
  }>;
}

function groupWindowFiles(
  windowEntries: ReadonlyArray<MasterChangeHistoryEntry>,
): ReadonlyArray<WindowFileGroup> {
  const groups = new Map<
    string,
    {
      canonicalPath: string;
      steps: Array<{ readonly entryId: string; readonly file: MasterChangeFileDiff }>;
    }
  >();

  for (const entry of windowEntries) {
    for (const file of entry.files) {
      const key = file.path.toLowerCase();
      const existing = groups.get(key);
      if (existing) {
        existing.canonicalPath = file.path;
        existing.steps.push({ entryId: entry.id, file });
      } else {
        groups.set(key, {
          canonicalPath: file.path,
          steps: [{ entryId: entry.id, file }],
        });
      }
    }
  }

  return Array.from(groups.entries()).map(([key, value]) => ({
    key,
    canonicalPath: value.canonicalPath,
    steps: value.steps,
  }));
}

/**
 * Returns Master-relative paths that require current disk content to reconstruct a clean net diff
 * across multiple sequential entries in the active change window.
 */
export function pathsNeedingCurrentContent(
  windowEntries: ReadonlyArray<MasterChangeHistoryEntry>,
): ReadonlyArray<string> {
  const paths: Array<string> = [];
  for (const group of groupWindowFiles(windowEntries)) {
    if (group.steps.length < 2) continue;
    const first = group.steps[0]!.file;
    const last = group.steps[group.steps.length - 1]!.file;
    if (first.status === "added" || last.status === "deleted") continue;
    paths.push(group.canonicalPath);
  }
  return paths;
}

/**
 * Computes a single clean net diff per changed file across `windowEntries` (chronological order,
 * oldest -> newest), collapsing repeated hunks from multiple turns/dreams into one unified diff
 * from the pre-first-unseen state to the end-of-window state.
 */
export function computeNetMasterFileDiffs(input: {
  readonly allChangeHistory: ReadonlyArray<MasterChangeHistoryEntry>;
  readonly windowEntries: ReadonlyArray<MasterChangeHistoryEntry>;
  readonly currentContentsByPath: ReadonlyMap<string, string | null>;
}): ReadonlyArray<MasterChangeFileDiff> {
  const groups = groupWindowFiles(input.windowEntries);
  if (groups.length === 0) return [];

  const allChronological = input.allChangeHistory.toReversed();
  const out: Array<MasterChangeFileDiff> = [];

  for (const group of groups) {
    if (group.steps.length === 1) {
      const single = group.steps[0]!.file;
      if (hasPatchChanges(single)) {
        out.push(single);
      }
      continue;
    }

    const firstStep = group.steps[0]!;
    const lastStep = group.steps[group.steps.length - 1]!;

    if (firstStep.file.status === "added" && lastStep.file.status === "deleted") {
      continue;
    }

    const allFileSteps: Array<{ readonly entryId: string; readonly file: MasterChangeFileDiff }> =
      [];
    for (const entry of allChronological) {
      const match = entry.files.find((file) => file.path.toLowerCase() === group.key);
      if (match) {
        allFileSteps.push({ entryId: entry.id, file: match });
      }
    }

    const startIdx = allFileSteps.findIndex((step) => step.entryId === firstStep.entryId);
    const endIdx = allFileSteps.findIndex((step) => step.entryId === lastStep.entryId);
    const spanSteps =
      startIdx !== -1 && endIdx >= startIdx
        ? allFileSteps.slice(startIdx, endIdx + 1)
        : group.steps;

    if (firstStep.file.status === "added") {
      let state: string | null = "";
      for (const step of spanSteps) {
        if (step.file.status === "deleted") {
          state = "";
          continue;
        }
        state = applyNormalizedPatch(state, step.file.patch, false);
        if (state === null) break;
      }
      if (state !== null) {
        const net = buildFileDiff(group.canonicalPath, "added", null, state);
        if (net !== null) out.push(net);
      } else if (hasPatchChanges(lastStep.file)) {
        out.push(lastStep.file);
      }
      continue;
    }

    if (lastStep.file.status === "deleted") {
      let state: string | null = "";
      for (let i = spanSteps.length - 1; i >= 0; i -= 1) {
        const step = spanSteps[i]!;
        state = applyNormalizedPatch(state, step.file.patch, true);
        if (state === null) break;
      }
      if (state !== null) {
        const net = buildFileDiff(group.canonicalPath, "deleted", state, null);
        if (net !== null) out.push(net);
      } else if (hasPatchChanges(lastStep.file)) {
        out.push(lastStep.file);
      }
      continue;
    }

    const currentDisk = input.currentContentsByPath.get(group.key);
    if (currentDisk === undefined) {
      if (hasPatchChanges(lastStep.file)) out.push(lastStep.file);
      continue;
    }

    let state: string | null = normalizeNewlines(currentDisk ?? "");
    if (endIdx !== -1) {
      for (let i = allFileSteps.length - 1; i > endIdx; i -= 1) {
        const step = allFileSteps[i]!;
        state = applyNormalizedPatch(state, step.file.patch, true);
        if (state === null) break;
      }
    }

    if (state === null) {
      if (hasPatchChanges(lastStep.file)) out.push(lastStep.file);
      continue;
    }

    const afterState = state;
    for (let i = spanSteps.length - 1; i >= 0; i -= 1) {
      const step = spanSteps[i]!;
      state = applyNormalizedPatch(state, step.file.patch, true);
      if (state === null) break;
    }

    if (state === null) {
      if (hasPatchChanges(lastStep.file)) out.push(lastStep.file);
      continue;
    }

    const net = buildFileDiff(group.canonicalPath, "modified", state, afterState);
    if (net !== null) {
      out.push(net);
    }
  }

  return out;
}
