import { isWindowsAbsolutePath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

const UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

export function normalizeWorkspacePathKey(target: string, path: Path.Path): string {
  return normalizeProjectPathForComparison(path.resolve(target));
}

export function workspacePathsEqual(left: string, right: string, path: Path.Path): boolean {
  return normalizeWorkspacePathKey(left, path) === normalizeWorkspacePathKey(right, path);
}

export function isNormalizedWorkspacePathWithin(
  candidateKey: string,
  rootKey: string,
  separator: string,
): boolean {
  if (candidateKey === rootKey) return true;
  const effectiveSeparator = isWindowsAbsolutePath(rootKey) ? "\\" : separator;
  const prefix =
    rootKey.endsWith("/") || rootKey.endsWith("\\") ? rootKey : `${rootKey}${effectiveSeparator}`;
  return candidateKey.startsWith(prefix);
}

export function resolveRealPathOrLexical(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> {
  const resolved = path.resolve(target);
  return fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
}

/** Reads at most `maxBytes` from the start of a UTF-8 file, returning `""` on missing/unreadable files. */
export function readBoundedUtf8File(
  fileSystem: FileSystem.FileSystem,
  filePath: string,
  maxBytes: number,
): Effect.Effect<string> {
  return fileSystem.open(filePath, { flag: "r" }).pipe(
    Effect.flatMap((file) => file.readAlloc(maxBytes)),
    Effect.scoped,
    Effect.map(
      Option.match({
        onNone: () => "",
        onSome: (bytes) => UTF8_DECODER.decode(bytes),
      }),
    ),
    Effect.orElseSucceed(() => ""),
  );
}
