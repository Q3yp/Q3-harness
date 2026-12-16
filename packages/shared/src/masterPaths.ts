import { humanizeMarkdownSlug } from "./markdownFrontmatter.ts";
import {
  isAbsolutePath,
  stripSlashPrefixedWindowsDrive,
  workspaceRelativeFilePath,
} from "./path.ts";

export type MasterManagedFileSection =
  | "constitution"
  | "principles"
  | "memory"
  | "workflows"
  | "subagents";

export type MasterManagedFileKind =
  | "principles"
  | "user"
  | "interactions"
  | "persona"
  | "memory"
  | "index"
  | "workflow"
  | "subagent";

export interface MasterManagedFileClassification {
  readonly section: Exclude<MasterManagedFileSection, "constitution">;
  readonly filePath: string;
  readonly kind: MasterManagedFileKind;
  readonly noteTitle?: string;
}

/**
 * Resolves a raw host or workspace-relative path into a clean POSIX path inside `masterRoot`.
 * Rejects absolute paths outside `masterRoot` and any traversal containing `..` segments.
 */
export function resolveMasterRelativePath(
  rawPath: string,
  masterRoot?: string | null,
  options: { readonly stripGitPrefix?: boolean } = {},
): string | null {
  let cleaned = rawPath
    .trim()
    .replace(/^"+|"+$/g, "")
    .replaceAll("\\", "/");
  if (cleaned.length === 0) return null;
  if (options.stripGitPrefix) {
    cleaned = cleaned.replace(/^[ab]\//, "");
  }
  cleaned = stripSlashPrefixedWindowsDrive(cleaned);

  if (masterRoot) {
    const insideRoot = workspaceRelativeFilePath(cleaned, masterRoot);
    if (insideRoot !== null) {
      if (insideRoot === "." || insideRoot.split("/").some((segment) => segment === "..")) {
        return null;
      }
      return insideRoot;
    }
  }
  if (isAbsolutePath(cleaned)) return null;

  const segments: Array<string> = [];
  for (const segment of cleaned.split("/")) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") return null;
    segments.push(segment);
  }
  return segments.length === 0 ? null : segments.join("/");
}

/**
 * Classifies a Master-relative path into its mutable section & kind, or returns `null`
 * for unmanaged paths, hidden dotfiles, or paths containing `..` traversal segments.
 */
export function classifyMasterManagedPath(
  relativePath: string,
): MasterManagedFileClassification | null {
  const normalized = resolveMasterRelativePath(relativePath);
  if (normalized === null) return null;

  const segments = normalized.split("/");
  if (segments.some((segment) => segment.startsWith("."))) return null;

  const lower = normalized.toLowerCase();
  if (lower === "agent.md") {
    return { section: "principles", filePath: "AGENT.md", kind: "principles" };
  }
  if (lower === "user.md") {
    return { section: "principles", filePath: "USER.md", kind: "user" };
  }
  if (lower === "interactions.md") {
    return { section: "principles", filePath: "INTERACTIONS.md", kind: "interactions" };
  }
  if (lower === "soul.md") {
    return { section: "principles", filePath: "SOUL.md", kind: "persona" };
  }
  if (lower === "memory.md") {
    return { section: "memory", filePath: "MEMORY.md", kind: "index" };
  }
  if (!lower.endsWith(".md") || segments.length < 2) return null;

  const topDir = segments[0]!.toLowerCase();
  if (topDir === "memory") {
    return {
      section: "memory",
      filePath: `memory/${segments.slice(1).join("/")}`,
      kind: "memory",
      noteTitle: humanizeMarkdownSlug(normalized),
    };
  }
  if (topDir === "workflows") {
    return {
      section: "workflows",
      filePath: `workflows/${segments.slice(1).join("/")}`,
      kind: "workflow",
      noteTitle: humanizeMarkdownSlug(normalized),
    };
  }
  if (topDir === "subagents") {
    return {
      section: "subagents",
      filePath: `subagents/${segments.slice(1).join("/")}`,
      kind: "subagent",
      noteTitle: humanizeMarkdownSlug(normalized),
    };
  }
  return null;
}

/** Returns true when `relativePath` is a mutable Master markdown file tracked in change history. */
export function isMasterManagedRelativePath(relativePath: string): boolean {
  return classifyMasterManagedPath(relativePath) !== null;
}

/** Returns true when `relativePath` points to the Master Constitution file. */
export function isMasterConstitutionRelativePath(relativePath: string): boolean {
  return resolveMasterRelativePath(relativePath)?.toLowerCase() === "constitution/constitution.md";
}

/** Returns true when `relativePath` is one of the core source files assembled into Master's AGENTS.md. */
export function isMasterAssembledSourceRelativePath(relativePath: string): boolean {
  const lower = resolveMasterRelativePath(relativePath)?.toLowerCase();
  return (
    lower === "soul.md" ||
    lower === "agent.md" ||
    lower === "user.md" ||
    lower === "interactions.md" ||
    lower === "memory.md"
  );
}

/** Maps any Master workspace-relative file path (including Constitution) to its Inspector section. */
export function masterSectionForRelativePath(relativePath: string): MasterManagedFileSection {
  if (isMasterConstitutionRelativePath(relativePath)) {
    return "constitution";
  }
  const normalized = resolveMasterRelativePath(relativePath);
  return (normalized !== null ? classifyMasterManagedPath(normalized)?.section : null) ?? "memory";
}
