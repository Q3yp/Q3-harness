import type { RunId } from "@t3tools/contracts";
import { toolGroupAction } from "@t3tools/client-runtime/work-log/presentation";
import {
  extractMarkdownHeadingAndSummary,
  humanizeMarkdownSlug,
  normalizeFrontmatterScalar,
  parseMarkdownFrontmatter,
} from "@t3tools/shared/markdownFrontmatter";
import {
  classifyMasterManagedPath,
  resolveMasterRelativePath,
  type MasterManagedFileClassification,
  type MasterManagedFileKind,
} from "@t3tools/shared/masterPaths";
import { collectToolFilePaths } from "@t3tools/shared/toolActivity";
import type { TimelineEntry, WorkLogEntry } from "~/session-logic";

export type MasterMemoryType = "feedback" | "project" | "reference" | "user" | "agent" | "other";

export interface ParsedMasterMemory {
  readonly name: string;
  readonly description: string;
  readonly type: MasterMemoryType;
  readonly modified: string | null;
  readonly body: string;
  readonly hasFrontmatter: boolean;
}

export type MasterMemoryUpdateKind = MasterManagedFileKind;

export interface MasterMemoryUpdate extends MasterManagedFileClassification {
  readonly diffStr?: string;
}

const VALID_MEMORY_TYPES = new Set<MasterMemoryType>([
  "feedback",
  "project",
  "reference",
  "user",
  "agent",
  "other",
]);

export function parseMasterMemoryMarkdown(
  contents: string,
  relativePath: string,
): ParsedMasterMemory {
  const { frontmatter, body, hasFrontmatter } = parseMarkdownFrontmatter(contents);
  const extracted = extractMarkdownHeadingAndSummary(body, {
    maxSummaryChars: 160,
    fallbackTitle: humanizeMarkdownSlug(relativePath),
  });
  if (!hasFrontmatter || frontmatter === null) {
    return {
      name: extracted.title,
      description: extracted.summary,
      type: "other",
      modified: null,
      body,
      hasFrontmatter,
    };
  }

  const rawType = normalizeFrontmatterScalar(frontmatter.type).toLowerCase() as MasterMemoryType;
  const type: MasterMemoryType = VALID_MEMORY_TYPES.has(rawType) ? rawType : "other";
  const modified =
    normalizeFrontmatterScalar(frontmatter.modified) ||
    normalizeFrontmatterScalar(frontmatter.updated) ||
    normalizeFrontmatterScalar(frontmatter.date) ||
    null;

  return {
    name:
      normalizeFrontmatterScalar(frontmatter.name) ||
      normalizeFrontmatterScalar(frontmatter.title) ||
      extracted.title,
    description:
      normalizeFrontmatterScalar(frontmatter.description) ||
      normalizeFrontmatterScalar(frontmatter.summary) ||
      extracted.summary,
    type,
    modified,
    body,
    hasFrontmatter: true,
  };
}

export function formatIsoDateToday(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function slugifyMasterNoteFileName(title: string, prefix: string): string {
  const asciiSlug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42);
  const datePart = formatIsoDateToday();
  if (asciiSlug.length >= 3) {
    return `${prefix}_${asciiSlug}.md`;
  }
  const suffix = Math.random().toString(36).slice(2, 7);
  return `${prefix}_${datePart.replaceAll("-", "")}_${suffix}.md`;
}

const WRITE_TOOL_NAME_PATTERN =
  /(write|edit|patch|create|update|save|append|replace|delete|remove)/i;

function workEntryEditedPaths(entry: WorkLogEntry): readonly string[] {
  const action = toolGroupAction(entry);
  if (
    action === "read" ||
    action === "file-search" ||
    action === "code-search" ||
    action === "search"
  ) {
    return [];
  }
  if (entry.changedFiles && entry.changedFiles.length > 0) {
    return entry.changedFiles;
  }
  const structured = entry.structuredPayload;
  if (
    structured?.type === "dynamic_tool" &&
    structured.toolName !== null &&
    WRITE_TOOL_NAME_PATTERN.test(structured.toolName)
  ) {
    return collectToolFilePaths({ input: structured.input });
  }
  if (
    action === "edit" &&
    entry.toolData !== null &&
    typeof entry.toolData === "object" &&
    !Array.isArray(entry.toolData)
  ) {
    return collectToolFilePaths(entry.toolData as Record<string, unknown>);
  }
  return [];
}

export function collectMasterMemoryUpdatesByRun(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  masterWorkspaceRoot: string | undefined,
): ReadonlyMap<RunId, ReadonlyArray<MasterMemoryUpdate>> {
  const byRun = new Map<RunId, MasterMemoryUpdate[]>();
  for (const entry of timelineEntries) {
    if (entry.kind !== "work") continue;
    const runId = entry.entry.runId;
    if (runId == null) continue;
    const rawPaths = workEntryEditedPaths(entry.entry);
    if (rawPaths.length === 0) continue;
    const diffStr =
      entry.entry.structuredPayload?.type === "file_change" &&
      typeof entry.entry.structuredPayload.diffStr === "string" &&
      entry.entry.structuredPayload.diffStr.trim().length > 0
        ? entry.entry.structuredPayload.diffStr
        : undefined;
    for (const rawPath of rawPaths) {
      const relative = resolveMasterRelativePath(rawPath, masterWorkspaceRoot);
      if (relative === null) continue;
      const classified = classifyMasterManagedPath(relative);
      if (classified === null) continue;
      const withDiff: MasterMemoryUpdate =
        diffStr !== undefined ? { ...classified, diffStr } : classified;
      const existing: Array<MasterMemoryUpdate> = byRun.get(runId) ?? [];
      const existingIndex = existing.findIndex(
        (item) => item.filePath.toLowerCase() === withDiff.filePath.toLowerCase(),
      );
      if (existingIndex === -1) {
        existing.push(withDiff);
        byRun.set(runId, existing);
      } else if (diffStr !== undefined && existing[existingIndex]?.diffStr === undefined) {
        existing[existingIndex] = withDiff;
      }
    }
  }
  return byRun;
}
