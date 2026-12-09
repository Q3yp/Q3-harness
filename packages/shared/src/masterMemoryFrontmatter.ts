import {
  extractMarkdownHeadingAndSummary,
  humanizeMarkdownSlug,
  normalizeFrontmatterScalar,
  parseMarkdownFrontmatter,
} from "./markdownFrontmatter.ts";

export type MasterMemoryType = "feedback" | "project" | "reference" | "user" | "agent" | "other";

const VALID_MASTER_MEMORY_TYPES: ReadonlySet<MasterMemoryType> = new Set([
  "feedback",
  "project",
  "reference",
  "user",
  "agent",
  "other",
]);

export interface ParsedMasterMemoryFrontmatter {
  readonly name: string | null;
  readonly description: string | null;
  readonly type: MasterMemoryType;
  readonly modified: string | null;
  readonly body: string;
  readonly hasFrontmatter: boolean;
}

export interface ParsedMasterMemory {
  readonly name: string;
  readonly description: string;
  readonly type: MasterMemoryType;
  readonly modified: string | null;
  readonly body: string;
  readonly hasFrontmatter: boolean;
}

export function parseMasterMemoryFrontmatterFields(
  markdown: string,
): ParsedMasterMemoryFrontmatter {
  const { frontmatter, body, hasFrontmatter } = parseMarkdownFrontmatter(markdown);
  if (!hasFrontmatter || frontmatter === null) {
    return {
      name: null,
      description: null,
      type: "other",
      modified: null,
      body,
      hasFrontmatter,
    };
  }

  const rawType = normalizeFrontmatterScalar(frontmatter.type).toLowerCase() as MasterMemoryType;
  const type: MasterMemoryType = VALID_MASTER_MEMORY_TYPES.has(rawType) ? rawType : "other";
  const name =
    normalizeFrontmatterScalar(frontmatter.name) ||
    normalizeFrontmatterScalar(frontmatter.title) ||
    null;
  const description =
    normalizeFrontmatterScalar(frontmatter.description) ||
    normalizeFrontmatterScalar(frontmatter.summary) ||
    null;
  const modified =
    normalizeFrontmatterScalar(frontmatter.modified) ||
    normalizeFrontmatterScalar(frontmatter.updated) ||
    normalizeFrontmatterScalar(frontmatter.date) ||
    null;

  return {
    name,
    description,
    type,
    modified,
    body,
    hasFrontmatter: true,
  };
}

export function parseMasterMemoryMarkdown(
  contents: string,
  relativePath: string,
): ParsedMasterMemory {
  const parsed = parseMasterMemoryFrontmatterFields(contents);
  const extracted = extractMarkdownHeadingAndSummary(parsed.body, {
    maxSummaryChars: 160,
    fallbackTitle: humanizeMarkdownSlug(relativePath),
  });
  return {
    name: parsed.name ?? extracted.title,
    description: parsed.description ?? extracted.summary,
    type: parsed.type,
    modified: parsed.modified,
    body: parsed.body,
    hasFrontmatter: parsed.hasFrontmatter,
  };
}
