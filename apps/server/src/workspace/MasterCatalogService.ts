// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import {
  IsoDateTime,
  MasterCatalogSlug,
  MasterSubagentEntry,
  MasterWorkflowEntry,
  ProviderInteractionMode,
  ProviderInstanceId,
  ProviderOptionSelections,
  RuntimeMode,
  ThreadToolOverrides,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import {
  extractMarkdownHeadingAndSummary,
  humanizeMarkdownSlug,
  normalizeFrontmatterScalar,
  parseMarkdownFrontmatter,
} from "@t3tools/shared/markdownFrontmatter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as MasterAssistantService from "./MasterAssistantService.ts";
import {
  isNormalizedWorkspacePathWithin,
  normalizeWorkspacePathKey,
  readBoundedUtf8File,
} from "./workspacePathUtils.ts";

const CATALOG_MAX_FILES_PER_DIR = 100;
const CATALOG_FILE_MAX_BYTES = 64 * 1024;

const decodeCatalogSlug = Schema.decodeUnknownOption(MasterCatalogSlug);
const decodeTrimmedNonEmpty = Schema.decodeUnknownOption(TrimmedNonEmptyString);
const decodeIsoDateTime = Schema.decodeUnknownOption(IsoDateTime);
const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeInteractionMode = Schema.decodeUnknownOption(ProviderInteractionMode);
const decodeOptionSelections = Schema.decodeUnknownOption(ProviderOptionSelections);
const decodeThreadToolOverrides = Schema.decodeUnknownOption(ThreadToolOverrides);

export interface ResolvedMasterThreadAttachments {
  readonly workflows: ReadonlyArray<MasterWorkflowEntry>;
  readonly subagents: ReadonlyArray<MasterSubagentEntry>;
  readonly subagentProfile: MasterSubagentEntry | null;
  readonly catalogIndex?: {
    readonly workflows: ReadonlyArray<{
      readonly slug: MasterCatalogSlug;
      readonly name: string;
      readonly description: string;
    }>;
    readonly subagents: ReadonlyArray<{
      readonly slug: MasterCatalogSlug;
      readonly name: string;
      readonly description: string;
    }>;
  };
}

/**
 * Canonical catalog key shared across file parsing, listing, lookups, and companion references.
 * Preserves Unicode letters/numbers (such as Chinese filenames) while normalizing case and whitespace.
 */
export function normalizeCatalogSlug(raw: string): string {
  return raw
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 128);
}

function parseSlugList(raw: unknown): ReadonlyArray<MasterCatalogSlug> {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Array<MasterCatalogSlug> = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const slug = normalizeCatalogSlug(entry);
    if (slug.length === 0 || seen.has(slug)) continue;
    const decoded = decodeCatalogSlug(slug);
    if (Option.isNone(decoded)) continue;
    seen.add(slug);
    out.push(decoded.value);
  }
  return out;
}

export function parseMasterSubagentMarkdown(input: {
  readonly relativePath: string;
  readonly raw: string;
  readonly mtimeMs?: number;
}): MasterSubagentEntry | null {
  const normalizedRelativePath = input.relativePath.replaceAll("\\", "/");
  const relativePathOpt = decodeTrimmedNonEmpty(normalizedRelativePath);
  if (Option.isNone(relativePathOpt)) return null;

  const stem = normalizedRelativePath.replace(/^subagents\//i, "").replace(/\.md$/i, "");
  const slugOpt = decodeCatalogSlug(normalizeCatalogSlug(stem));
  if (Option.isNone(slugOpt)) return null;
  const slug = slugOpt.value;

  const { frontmatter, body } = parseMarkdownFrontmatter(input.raw);
  const extracted = extractMarkdownHeadingAndSummary(body, { maxSummaryChars: 180 });

  const nameRaw =
    normalizeFrontmatterScalar(frontmatter?.name) ||
    normalizeFrontmatterScalar(frontmatter?.title) ||
    extracted.title ||
    humanizeMarkdownSlug(slug);
  const nameOpt = decodeTrimmedNonEmpty(nameRaw);
  const name = Option.isSome(nameOpt) ? nameOpt.value : TrimmedNonEmptyString.make(slug);

  const description =
    normalizeFrontmatterScalar(frontmatter?.description) ||
    normalizeFrontmatterScalar(frontmatter?.summary) ||
    extracted.summary;

  const rawProviderInstanceId = normalizeFrontmatterScalar(
    frontmatter?.providerInstanceId ?? frontmatter?.provider,
  );
  const providerInstanceId =
    rawProviderInstanceId.length > 0
      ? Option.getOrUndefined(decodeProviderInstanceId(rawProviderInstanceId))
      : undefined;
  const rawModel = normalizeFrontmatterScalar(frontmatter?.model);
  const model =
    rawModel.length > 0 ? Option.getOrUndefined(decodeTrimmedNonEmpty(rawModel)) : undefined;
  const options =
    frontmatter?.options !== undefined
      ? Option.getOrUndefined(decodeOptionSelections(frontmatter.options))
      : undefined;
  const runtimeMode =
    frontmatter?.runtimeMode !== undefined
      ? Option.getOrUndefined(decodeRuntimeMode(frontmatter.runtimeMode))
      : undefined;
  const interactionMode =
    frontmatter?.interactionMode !== undefined
      ? Option.getOrUndefined(decodeInteractionMode(frontmatter.interactionMode))
      : undefined;
  const rawIsolation = normalizeFrontmatterScalar(frontmatter?.isolation).toLowerCase();
  const isolation =
    rawIsolation === "shared" || rawIsolation === "worktree" ? rawIsolation : undefined;
  const readOnly = typeof frontmatter?.readOnly === "boolean" ? frontmatter.readOnly : undefined;
  const tools =
    frontmatter?.tools !== undefined
      ? Option.getOrUndefined(decodeThreadToolOverrides(frontmatter.tools))
      : undefined;
  const modifiedAt =
    input.mtimeMs !== undefined && Number.isFinite(input.mtimeMs) && input.mtimeMs > 0
      ? Option.flatMap(DateTime.make(input.mtimeMs), (dateTime) =>
          decodeIsoDateTime(DateTime.formatIso(dateTime)),
        ).pipe(Option.getOrUndefined)
      : undefined;

  return {
    slug,
    relativePath: relativePathOpt.value,
    name,
    description,
    ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(options !== undefined ? { options } : {}),
    ...(runtimeMode !== undefined ? { runtimeMode } : {}),
    ...(interactionMode !== undefined ? { interactionMode } : {}),
    ...(isolation !== undefined ? { isolation } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(tools !== undefined ? { tools } : {}),
    body,
    ...(modifiedAt !== undefined ? { modifiedAt } : {}),
  };
}

export function parseMasterWorkflowMarkdown(input: {
  readonly relativePath: string;
  readonly raw: string;
  readonly mtimeMs?: number;
}): MasterWorkflowEntry | null {
  const normalizedRelativePath = input.relativePath.replaceAll("\\", "/");
  const relativePathOpt = decodeTrimmedNonEmpty(normalizedRelativePath);
  if (Option.isNone(relativePathOpt)) return null;

  const stem = normalizedRelativePath.replace(/^workflows\//i, "").replace(/\.md$/i, "");
  const slugOpt = decodeCatalogSlug(normalizeCatalogSlug(stem));
  if (Option.isNone(slugOpt)) return null;
  const slug = slugOpt.value;

  const { frontmatter, body } = parseMarkdownFrontmatter(input.raw);
  const extracted = extractMarkdownHeadingAndSummary(body, { maxSummaryChars: 180 });

  const nameRaw =
    normalizeFrontmatterScalar(frontmatter?.name) ||
    normalizeFrontmatterScalar(frontmatter?.title) ||
    extracted.title ||
    humanizeMarkdownSlug(slug);
  const nameOpt = decodeTrimmedNonEmpty(nameRaw);
  const name = Option.isSome(nameOpt) ? nameOpt.value : TrimmedNonEmptyString.make(slug);

  const description =
    normalizeFrontmatterScalar(frontmatter?.description) ||
    normalizeFrontmatterScalar(frontmatter?.summary) ||
    extracted.summary;
  const subagents = parseSlugList(frontmatter?.subagents);
  const appliesTo = normalizeFrontmatterScalar(frontmatter?.appliesTo);
  const modifiedAt =
    input.mtimeMs !== undefined && Number.isFinite(input.mtimeMs) && input.mtimeMs > 0
      ? Option.flatMap(DateTime.make(input.mtimeMs), (dateTime) =>
          decodeIsoDateTime(DateTime.formatIso(dateTime)),
        ).pipe(Option.getOrUndefined)
      : undefined;

  return {
    slug,
    relativePath: relativePathOpt.value,
    name,
    description,
    ...(subagents.length > 0 ? { subagents } : {}),
    ...(appliesTo.length > 0 ? { appliesTo } : {}),
    body,
    ...(modifiedAt !== undefined ? { modifiedAt } : {}),
  };
}

export class MasterCatalogService extends Context.Service<
  MasterCatalogService,
  {
    readonly listCatalog: (masterRoot?: string) => Effect.Effect<{
      readonly subagents: ReadonlyArray<MasterSubagentEntry>;
      readonly workflows: ReadonlyArray<MasterWorkflowEntry>;
    }>;
    readonly getSubagent: (
      slug: string,
      masterRoot?: string,
    ) => Effect.Effect<Option.Option<MasterSubagentEntry>>;
    readonly getWorkflow: (
      slug: string,
      masterRoot?: string,
    ) => Effect.Effect<Option.Option<MasterWorkflowEntry>>;
    readonly resolveThreadAttachments: (input: {
      readonly attachedWorkflows?: ReadonlyArray<string> | undefined;
      readonly attachedSubagents?: ReadonlyArray<string> | undefined;
      readonly subagentProfile?: string | null | undefined;
      readonly includeCatalogIndex?: boolean | undefined;
      readonly masterRoot?: string | undefined;
    }) => Effect.Effect<ResolvedMasterThreadAttachments>;
  }
>()("t3/workspace/MasterCatalogService") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const masterAssistant = Option.getOrUndefined(
    yield* Effect.serviceOption(MasterAssistantService.MasterAssistantService),
  );

  const resolveMasterRoot = (override?: string): Effect.Effect<string | null> => {
    if (override !== undefined && override.trim().length > 0) {
      return Effect.succeed(override);
    }
    if (masterAssistant === undefined) return Effect.succeed(null);
    return masterAssistant.masterRoot.pipe(Effect.orElseSucceed(() => null));
  };

  const realpathOrNull = (target: string) =>
    Effect.promise(() => NodeFSP.realpath(path.resolve(target)).catch(() => null));

  const lstatOrNull = (target: string) =>
    Effect.promise(() => NodeFSP.lstat(target).catch(() => null));

  const isStrictlyInsideRealRoot = (realRootKey: string, candidateRealPath: string): boolean => {
    const candidateKey = normalizeWorkspacePathKey(candidateRealPath, path);
    return (
      candidateKey !== realRootKey &&
      isNormalizedWorkspacePathWithin(candidateKey, realRootKey, path.sep)
    );
  };

  const scanDir = Effect.fn("MasterCatalogService.scanDir")(function* (
    realMasterRoot: string,
    realRootKey: string,
    subDir: "subagents" | "workflows",
  ) {
    const dirPath = path.join(realMasterRoot, subDir);
    const dirLstat = yield* lstatOrNull(dirPath);
    if (dirLstat === null || dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
      return [] as ReadonlyArray<{
        readonly relativePath: string;
        readonly raw: string;
        readonly mtimeMs: number;
      }>;
    }
    const realDirPath = yield* realpathOrNull(dirPath);
    if (realDirPath === null || !isStrictlyInsideRealRoot(realRootKey, realDirPath)) {
      return [] as ReadonlyArray<{
        readonly relativePath: string;
        readonly raw: string;
        readonly mtimeMs: number;
      }>;
    }
    const names = yield* fileSystem
      .readDirectory(realDirPath)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    const files: Array<{
      readonly relativePath: string;
      readonly raw: string;
      readonly mtimeMs: number;
    }> = [];
    for (const name of names.toSorted()) {
      const lower = name.toLowerCase();
      if (name.startsWith(".") || !lower.endsWith(".md") || lower === "readme.md") continue;
      if (files.length >= CATALOG_MAX_FILES_PER_DIR) break;
      const fullPath = path.join(realDirPath, name);
      const entryLstat = yield* lstatOrNull(fullPath);
      if (entryLstat === null || entryLstat.isSymbolicLink() || !entryLstat.isFile()) continue;
      const realFilePath = yield* realpathOrNull(fullPath);
      if (realFilePath === null || !isStrictlyInsideRealRoot(realRootKey, realFilePath)) continue;
      const rawMtimeMs = Number(entryLstat.mtimeMs);
      const mtimeMs = Number.isFinite(rawMtimeMs) ? rawMtimeMs : 0;
      const raw = yield* readBoundedUtf8File(fileSystem, realFilePath, CATALOG_FILE_MAX_BYTES);
      files.push({
        relativePath: `${subDir}/${name}`,
        raw,
        mtimeMs,
      });
    }
    return files;
  });

  const listCatalog: MasterCatalogService["Service"]["listCatalog"] = Effect.fn(
    "MasterCatalogService.listCatalog",
  )(function* (overrideMasterRoot) {
    const masterRoot = yield* resolveMasterRoot(overrideMasterRoot);
    if (masterRoot === null) {
      return { subagents: [], workflows: [] };
    }
    const realMasterRoot = yield* realpathOrNull(masterRoot);
    if (realMasterRoot === null) {
      return { subagents: [], workflows: [] };
    }
    const realRootKey = normalizeWorkspacePathKey(realMasterRoot, path);
    const [subagentFiles, workflowFiles] = yield* Effect.all([
      scanDir(realMasterRoot, realRootKey, "subagents"),
      scanDir(realMasterRoot, realRootKey, "workflows"),
    ]);
    const subagents = subagentFiles
      .flatMap((file) => {
        const parsed = parseMasterSubagentMarkdown(file);
        return parsed === null ? [] : [parsed];
      })
      .toSorted((left, right) => left.name.localeCompare(right.name));
    const workflows = workflowFiles
      .flatMap((file) => {
        const parsed = parseMasterWorkflowMarkdown(file);
        return parsed === null ? [] : [parsed];
      })
      .toSorted((left, right) => left.name.localeCompare(right.name));
    return { subagents, workflows };
  });

  const getSubagent: MasterCatalogService["Service"]["getSubagent"] = Effect.fn(
    "MasterCatalogService.getSubagent",
  )(function* (slug, overrideMasterRoot) {
    const target = normalizeCatalogSlug(slug);
    if (target.length === 0) return Option.none();
    const { subagents } = yield* listCatalog(overrideMasterRoot);
    const match = subagents.find((entry) => normalizeCatalogSlug(entry.slug) === target);
    return match === undefined ? Option.none() : Option.some(match);
  });

  const getWorkflow: MasterCatalogService["Service"]["getWorkflow"] = Effect.fn(
    "MasterCatalogService.getWorkflow",
  )(function* (slug, overrideMasterRoot) {
    const target = normalizeCatalogSlug(slug);
    if (target.length === 0) return Option.none();
    const { workflows } = yield* listCatalog(overrideMasterRoot);
    const match = workflows.find((entry) => normalizeCatalogSlug(entry.slug) === target);
    return match === undefined ? Option.none() : Option.some(match);
  });

  const resolveThreadAttachments: MasterCatalogService["Service"]["resolveThreadAttachments"] =
    Effect.fn("MasterCatalogService.resolveThreadAttachments")(function* (input) {
      const requestedWorkflows = (input.attachedWorkflows ?? [])
        .map(normalizeCatalogSlug)
        .filter((slug) => slug.length > 0);
      const requestedSubagents = (input.attachedSubagents ?? [])
        .map(normalizeCatalogSlug)
        .filter((slug) => slug.length > 0);
      const requestedProfile =
        input.subagentProfile != null ? normalizeCatalogSlug(input.subagentProfile) : "";
      const includeCatalogIndex = input.includeCatalogIndex === true;

      if (
        requestedWorkflows.length === 0 &&
        requestedSubagents.length === 0 &&
        requestedProfile.length === 0 &&
        !includeCatalogIndex
      ) {
        return { workflows: [], subagents: [], subagentProfile: null };
      }

      const catalog = yield* listCatalog(input.masterRoot);
      const workflowBySlug = new Map(
        catalog.workflows.map((entry) => [normalizeCatalogSlug(entry.slug), entry]),
      );
      const subagentBySlug = new Map(
        catalog.subagents.map((entry) => [normalizeCatalogSlug(entry.slug), entry]),
      );

      const workflows: Array<MasterWorkflowEntry> = [];
      const seenWorkflows = new Set<string>();
      for (const slug of requestedWorkflows) {
        if (seenWorkflows.has(slug)) continue;
        const entry = workflowBySlug.get(slug);
        if (entry !== undefined) {
          seenWorkflows.add(slug);
          workflows.push(entry);
        }
      }

      const subagents: Array<MasterSubagentEntry> = [];
      const seenSubagents = new Set<string>();
      const addSubagent = (slug: string) => {
        const key = normalizeCatalogSlug(slug);
        if (key.length === 0 || seenSubagents.has(key)) return;
        const entry = subagentBySlug.get(key);
        if (entry !== undefined) {
          seenSubagents.add(key);
          subagents.push(entry);
        }
      };
      for (const slug of requestedSubagents) {
        addSubagent(slug);
      }
      for (const workflow of workflows) {
        for (const companionSlug of workflow.subagents ?? []) {
          addSubagent(companionSlug);
        }
      }

      const subagentProfile =
        requestedProfile.length > 0 ? (subagentBySlug.get(requestedProfile) ?? null) : null;

      return {
        workflows,
        subagents,
        subagentProfile,
        ...(includeCatalogIndex && (catalog.workflows.length > 0 || catalog.subagents.length > 0)
          ? {
              catalogIndex: {
                workflows: catalog.workflows.map((entry) => ({
                  slug: entry.slug,
                  name: entry.name,
                  description: entry.description,
                })),
                subagents: catalog.subagents.map((entry) => ({
                  slug: entry.slug,
                  name: entry.name,
                  description: entry.description,
                })),
              },
            }
          : {}),
      };
    });

  return MasterCatalogService.of({
    listCatalog,
    getSubagent,
    getWorkflow,
    resolveThreadAttachments,
  });
});

export const layer = Layer.effect(MasterCatalogService, make);
