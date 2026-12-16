import { parse as parseYaml } from "yaml";

const LEADING_FRONTMATTER =
  /^\uFEFF?---[ \t]*(?:\r\n|\r|\n)(?:[\s\S]*?(?:\r\n|\r|\n))??(?:---|\.\.\.)[ \t]*(?=\r\n|\r|\n|$)/;

const LEADING_FRONTMATTER_CAPTURE =
  /^\uFEFF?---[ \t]*(?:\r\n|\r|\n)([\s\S]*?(?:\r\n|\r|\n))??(?:---|\.\.\.)[ \t]*(?:\r\n|\r|\n|$)/;

export interface ParsedMarkdownFrontmatter {
  readonly frontmatter: Record<string, unknown> | null;
  readonly body: string;
  readonly hasFrontmatter: boolean;
}

/**
 * Blanks a leading YAML frontmatter block so rendered previews skip it instead
 * of showing a rule and a setext heading. Masked characters become spaces and
 * line breaks stay, so source offsets (task checkbox edits) stay valid.
 */
export function maskMarkdownFrontmatter(markdown: string): string {
  return markdown.replace(LEADING_FRONTMATTER, (block) =>
    block.replace(/[^\r\n]+/g, (run) => " ".repeat(run.length)),
  );
}

/** Normalizes a YAML frontmatter scalar into a single-line trimmed string. */
export function normalizeFrontmatterScalar(value: unknown): string {
  if (typeof value === "string") {
    return value.replaceAll(/\s+/g, " ").trim();
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

/**
 * Splits and parses a leading YAML frontmatter block (`--- ... ---` or `...`).
 * Malformed YAML yields `frontmatter: null` while preserving the trimmed body.
 */
export function parseMarkdownFrontmatter(markdown: string): ParsedMarkdownFrontmatter {
  const match = LEADING_FRONTMATTER_CAPTURE.exec(markdown);
  if (match === null) {
    return {
      frontmatter: null,
      body: markdown.replace(/^\uFEFF/, "").trim(),
      hasFrontmatter: false,
    };
  }
  let frontmatter: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = parseYaml(match[1] ?? "");
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      frontmatter = parsed as Record<string, unknown>;
    }
  } catch {
    frontmatter = null;
  }
  return {
    frontmatter,
    body: markdown.slice(match[0].length).trim(),
    hasFrontmatter: true,
  };
}

/** Formats a relative markdown path or catalog slug into a readable fallback title. */
export function humanizeMarkdownSlug(relativePathOrSlug: string): string {
  const normalized = relativePathOrSlug.replaceAll("\\", "/");
  const base = normalized.split("/").pop() ?? normalized;
  const withoutExt = base.replace(/\.md$/i, "");
  const stem = withoutExt.replace(/^\d{4}-\d{2}-\d{2}[-_]?/, "");
  const cleaned = stem.replace(/[-_]+/g, " ").trim();
  if (cleaned.length === 0) return withoutExt;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/** Extracts the first markdown heading and a short plain summary from a markdown body. */
export function extractMarkdownHeadingAndSummary(
  body: string,
  options: {
    readonly maxSummaryChars?: number;
    readonly fallbackTitle?: string;
  } = {},
): { readonly title: string; readonly summary: string } {
  const maxSummaryChars = options.maxSummaryChars ?? 160;
  let title = "";
  const summaryLines: Array<string> = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line === "---") continue;
    if (!title && line.startsWith("#")) {
      title = line.replace(/^#+\s*/, "").trim();
      continue;
    }
    if (!line.startsWith("#") && !line.startsWith("```")) {
      summaryLines.push(line.replace(/^[-*]\s+/, ""));
      if (summaryLines.join(" ").length >= maxSummaryChars) break;
    }
  }
  return {
    title: title || (options.fallbackTitle ?? ""),
    summary: summaryLines.join(" ").slice(0, maxSummaryChars).trim(),
  };
}
