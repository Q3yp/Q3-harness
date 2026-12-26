import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/atom-registry";
import { writeFileAtomically } from "../../lib/atomic-file";

const MASTER_BADGE_DIRECTORY = "master-state";
const MASTER_BADGE_FILE = "seen-badges.json";

export const masterBrainSeenAtByEnvAtom = Atom.make<Readonly<Record<string, number>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:master-brain-seen-at"),
);

let hydrated = false;

async function resolveBadgeFile() {
  const { Directory, File, Paths } = await import("expo-file-system");
  return new File(new Directory(Paths.document, MASTER_BADGE_DIRECTORY), MASTER_BADGE_FILE);
}

export async function hydrateMasterBrainSeenAt(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  try {
    const file = await resolveBadgeFile();
    if (!file.exists) return;
    const raw = await file.text();
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const validated: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        validated[key] = value;
      }
    }
    const current = appAtomRegistry.get(masterBrainSeenAtByEnvAtom);
    const merged: Record<string, number> = { ...validated };
    for (const [key, value] of Object.entries(current)) {
      merged[key] = Math.max(merged[key] ?? 0, value);
    }
    appAtomRegistry.set(masterBrainSeenAtByEnvAtom, merged);
  } catch {
    // Non-fatal: unread badges default cleanly to epoch 0 until viewed.
  }
}

export function markMasterBrainChangesSeen(
  environmentId: EnvironmentId,
  atMs: number = Date.now(),
): void {
  const key = String(environmentId);
  const current = appAtomRegistry.get(masterBrainSeenAtByEnvAtom);
  const nextAtMs = Math.max(current[key] ?? 0, atMs);
  if (current[key] === nextAtMs) return;
  const next = { ...current, [key]: nextAtMs };
  appAtomRegistry.set(masterBrainSeenAtByEnvAtom, next);
  void resolveBadgeFile()
    .then((file) => writeFileAtomically(file, JSON.stringify(next)))
    .catch(() => undefined);
}
