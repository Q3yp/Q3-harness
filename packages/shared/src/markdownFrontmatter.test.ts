import { describe, expect, it } from "vite-plus/test";

import {
  extractMarkdownHeadingAndSummary,
  humanizeMarkdownSlug,
  maskMarkdownFrontmatter,
  normalizeFrontmatterScalar,
  parseMarkdownFrontmatter,
} from "./markdownFrontmatter.ts";
import {
  classifyMasterManagedPath,
  isMasterAssembledSourceRelativePath,
  isMasterManagedRelativePath,
  masterSectionForRelativePath,
  resolveMasterRelativePath,
} from "./masterPaths.ts";

describe("maskMarkdownFrontmatter", () => {
  it("blanks leading frontmatter without moving later offsets", () => {
    const markdown = "---\r\nname: skill\r\n---\r\n# Skill\n- [ ] item\n";
    const masked = maskMarkdownFrontmatter(markdown);

    expect(masked).toBe("   \r\n           \r\n   \r\n# Skill\n- [ ] item\n");
    expect(masked.indexOf("[ ]")).toBe(markdown.indexOf("[ ]"));
  });

  it("leaves unterminated or non-leading fences alone", () => {
    expect(maskMarkdownFrontmatter("---\na: 1\n")).toBe("---\na: 1\n");
    expect(maskMarkdownFrontmatter("# A\n---\nb\n---\n")).toBe("# A\n---\nb\n---\n");
    expect(maskMarkdownFrontmatter("---\na: 1\n----\n")).toBe("---\na: 1\n----\n");
  });
});

describe("parseMarkdownFrontmatter & masterPaths", () => {
  it("parses YAML frontmatter with folded scalars and extracts heading and summary", () => {
    const parsed = parseMarkdownFrontmatter(
      "---\nname: UI Reviewer\ndescription: >\n  Audits hierarchy\n  and spacing\n---\n\n# Fallback Title\nBody summary line.\n",
    );
    expect(parsed.hasFrontmatter).toBe(true);
    expect(normalizeFrontmatterScalar(parsed.frontmatter?.name)).toBe("UI Reviewer");
    expect(normalizeFrontmatterScalar(parsed.frontmatter?.description)).toBe(
      "Audits hierarchy and spacing",
    );
    expect(
      extractMarkdownHeadingAndSummary(parsed.body, {
        fallbackTitle: humanizeMarkdownSlug("memory/2026-12-01-ui-review.md"),
      }),
    ).toEqual({
      title: "Fallback Title",
      summary: "Body summary line.",
    });
  });

  it("resolves Master managed paths case-insensitively and rejects nested .. traversals", () => {
    expect(
      resolveMasterRelativePath(
        "C:\\Users\\me\\.t3\\master\\Memory\\note.md",
        "c:/users/me/.t3/master",
      ),
    ).toBe("Memory/note.md");
    expect(classifyMasterManagedPath("Memory/prefs.md")?.filePath).toBe("memory/prefs.md");
    expect(classifyMasterManagedPath("agent.md")?.filePath).toBe("AGENT.md");
    expect(classifyMasterManagedPath("user.md")).toEqual({
      section: "principles",
      filePath: "USER.md",
      kind: "user",
    });
    expect(classifyMasterManagedPath("interactions.md")).toEqual({
      section: "principles",
      filePath: "INTERACTIONS.md",
      kind: "interactions",
    });
    expect(isMasterAssembledSourceRelativePath("USER.md")).toBe(true);
    expect(isMasterAssembledSourceRelativePath("interactions.md")).toBe(true);
    expect(masterSectionForRelativePath("INTERACTIONS.md")).toBe("principles");
    expect(isMasterManagedRelativePath("memory/sub/../outside.md")).toBe(false);
    expect(isMasterManagedRelativePath("memory/.dream-state.json")).toBe(false);
    expect(resolveMasterRelativePath("/master/memory/../outside.md", "/master")).toBeNull();
  });
});
