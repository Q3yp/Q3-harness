// oxlint-disable effecttsgo/node-builtin-import -- safe symlink-free Master directory scanning uses Node fs/promises directly.
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  isNormalizedWorkspacePathWithin,
  normalizeWorkspacePathKey,
  readBoundedUtf8File,
} from "./workspacePathUtils.ts";

export class MasterInternalPathError extends Schema.TaggedError<MasterInternalPathError>()(
  "MasterInternalPathError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ScannedMasterMarkdownFile {
  readonly fullPath: string;
  readonly relativePath: string;
  readonly mtimeMs: number;
}

export const realpathOrNull = (target: string, path: Path.Path) =>
  Effect.promise(() => NodeFSP.realpath(path.resolve(target)).catch(() => null));

const lstatOrNull = (target: string) =>
  Effect.promise(() => NodeFSP.lstat(target).catch(() => null));

function isStrictlyInsideRealRoot(
  realRootKey: string,
  candidateRealPath: string,
  path: Path.Path,
): boolean {
  const candidateKey = normalizeWorkspacePathKey(candidateRealPath, path);
  return (
    candidateKey !== realRootKey &&
    isNormalizedWorkspacePathWithin(candidateKey, realRootKey, path.sep)
  );
}

/**
 * Verifies that `relativeSegments` under `masterRoot` do not cross `.git` or follow any symlink
 * on the parent directories or leaf file, returning the canonical file path inside `masterRoot`.
 */
export const resolveSafeMasterInternalPath = Effect.fn(
  "masterSafeFs.resolveSafeMasterInternalPath",
)(function* (masterRoot: string, relativeSegments: ReadonlyArray<string>, path: Path.Path) {
  if (
    relativeSegments.length === 0 ||
    relativeSegments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        segment.toLowerCase() === ".git" ||
        segment.includes("/") ||
        segment.includes("\\"),
    )
  ) {
    return yield* new MasterInternalPathError({
      message: "Invalid Master internal relative path",
    });
  }
  const realMasterRoot = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(path.resolve(masterRoot)),
    catch: (cause) =>
      new MasterInternalPathError({ message: "Failed to resolve Master root", cause }),
  });
  const rootStat = yield* Effect.tryPromise({
    try: () => NodeFSP.lstat(realMasterRoot),
    catch: (cause) =>
      new MasterInternalPathError({ message: "Failed to inspect Master root", cause }),
  });
  if (!rootStat.isDirectory()) {
    return yield* new MasterInternalPathError({ message: "Master root is not a directory" });
  }
  const realRootKey = normalizeWorkspacePathKey(realMasterRoot, path);
  let current = realMasterRoot;
  for (let index = 0; index < relativeSegments.length - 1; index += 1) {
    const segment = relativeSegments[index]!;
    current = path.join(current, segment);
    const stat = yield* Effect.tryPromise({
      try: () =>
        NodeFSP.lstat(current).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        }),
      catch: (cause) =>
        new MasterInternalPathError({
          message: `Failed to inspect Master internal directory: ${segment}`,
          cause,
        }),
    });
    if (stat !== null) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return yield* new MasterInternalPathError({
          message: `Refusing to traverse symlink or non-directory inside Master root: ${segment}`,
        });
      }
      const realDir = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(current),
        catch: (cause) =>
          new MasterInternalPathError({
            message: `Failed to resolve Master internal directory: ${segment}`,
            cause,
          }),
      });
      if (!isStrictlyInsideRealRoot(realRootKey, realDir, path)) {
        return yield* new MasterInternalPathError({
          message: "Master internal directory escaped masterRoot",
        });
      }
    }
  }
  const leafPath = path.join(current, relativeSegments[relativeSegments.length - 1]!);
  const leafStat = yield* Effect.tryPromise({
    try: () =>
      NodeFSP.lstat(leafPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }),
    catch: (cause) =>
      new MasterInternalPathError({
        message: `Failed to inspect Master internal file: ${leafPath}`,
        cause,
      }),
  });
  if (leafStat !== null) {
    if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
      return yield* new MasterInternalPathError({
        message: `Refusing to access symlink or non-file inside Master root: ${leafPath}`,
      });
    }
    const realLeaf = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(leafPath),
      catch: (cause) =>
        new MasterInternalPathError({
          message: `Failed to resolve Master internal file: ${leafPath}`,
          cause,
        }),
    });
    if (!isStrictlyInsideRealRoot(realRootKey, realLeaf, path)) {
      return yield* new MasterInternalPathError({
        message: "Master internal file escaped masterRoot",
      });
    }
  }
  return leafPath;
});

/**
 * Safely scans markdown files under `<masterRoot>/<subDir>`, refusing symlinks, hidden entries,
 * and any path whose realpath escapes `masterRoot`.
 */
export const scanSafeMasterMarkdownFiles = Effect.fn("masterSafeFs.scanSafeMasterMarkdownFiles")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly masterRoot: string;
    readonly subDir: string;
    readonly recursive?: boolean;
    readonly skipReadme?: boolean;
    readonly maxFiles?: number;
  }): Effect.fn.Return<ReadonlyArray<ScannedMasterMarkdownFile>> {
    const { fileSystem, path } = input;
    const realMasterRoot = yield* realpathOrNull(input.masterRoot, path);
    if (realMasterRoot === null) return [];
    const realRootKey = normalizeWorkspacePathKey(realMasterRoot, path);

    const startDir = path.join(realMasterRoot, input.subDir);
    const startLstat = yield* lstatOrNull(startDir);
    if (startLstat === null || startLstat.isSymbolicLink() || !startLstat.isDirectory()) {
      return [];
    }
    const realStartDir = yield* realpathOrNull(startDir, path);
    if (realStartDir === null || !isStrictlyInsideRealRoot(realRootKey, realStartDir, path)) {
      return [];
    }

    const out: Array<ScannedMasterMarkdownFile> = [];
    const visit: (dirPath: string) => Effect.Effect<void> = Effect.fn("masterSafeFs.visit")(
      function* (dirPath: string) {
        if (input.maxFiles !== undefined && out.length >= input.maxFiles) return;
        const names = yield* fileSystem
          .readDirectory(dirPath)
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
        for (const name of names.toSorted()) {
          if (input.maxFiles !== undefined && out.length >= input.maxFiles) break;
          if (name.startsWith(".")) continue;
          const fullPath = path.join(dirPath, name);
          const entryLstat = yield* lstatOrNull(fullPath);
          if (entryLstat === null || entryLstat.isSymbolicLink()) continue;
          if (entryLstat.isDirectory()) {
            if (input.recursive !== true) continue;
            const realSubDir = yield* realpathOrNull(fullPath, path);
            if (realSubDir === null || !isStrictlyInsideRealRoot(realRootKey, realSubDir, path)) {
              continue;
            }
            yield* visit(realSubDir);
            continue;
          }
          const lower = name.toLowerCase();
          if (
            !entryLstat.isFile() ||
            !lower.endsWith(".md") ||
            (input.skipReadme === true && lower === "readme.md")
          ) {
            continue;
          }
          const realFilePath = yield* realpathOrNull(fullPath, path);
          if (realFilePath === null || !isStrictlyInsideRealRoot(realRootKey, realFilePath, path)) {
            continue;
          }
          const rawMtimeMs = Number(entryLstat.mtimeMs);
          const mtimeMs = Number.isFinite(rawMtimeMs) ? rawMtimeMs : 0;
          const relativePath = path.relative(realMasterRoot, realFilePath).replaceAll("\\", "/");
          out.push({ fullPath: realFilePath, relativePath, mtimeMs });
        }
      },
    );

    yield* visit(realStartDir);
    return out;
  },
);

/**
 * Safely reads a single regular file directly under `masterRoot`, refusing symlinks and escapes.
 */
export const readSafeMasterRootFile = Effect.fn("masterSafeFs.readSafeMasterRootFile")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly realMasterRoot: string;
    readonly realRootKey: string;
    readonly fileName: string;
    readonly maxBytes: number;
  }): Effect.fn.Return<string | null> {
    const fullPath = input.path.join(input.realMasterRoot, input.fileName);
    const stat = yield* lstatOrNull(fullPath);
    if (stat === null || stat.isSymbolicLink() || !stat.isFile()) return null;
    const realFilePath = yield* realpathOrNull(fullPath, input.path);
    if (
      realFilePath === null ||
      !isStrictlyInsideRealRoot(input.realRootKey, realFilePath, input.path)
    ) {
      return null;
    }
    return yield* readBoundedUtf8File(input.fileSystem, realFilePath, input.maxBytes);
  },
);
