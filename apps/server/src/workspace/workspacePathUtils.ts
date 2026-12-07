import { isWindowsAbsolutePath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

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
