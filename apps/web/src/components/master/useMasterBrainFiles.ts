import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useStableCallback } from "~/hooks/useStableCallback";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { toastManager } from "../ui/toast";
import { MEMORY_INDEX_PATH, type LoadedMemoryEntry } from "./MasterMemoriesSection";
import { CONSTITUTION_PATH, CORE_PRINCIPLES } from "./MasterPrinciplesSection";
import { parseMasterMemoryMarkdown } from "./masterMemoryFrontmatter";

function parseSortableDate(modified: string | null): number {
  if (!modified) return 0;
  const parsed = Date.parse(modified);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function useMasterBrainFiles(input: {
  readonly environmentId: EnvironmentId;
  readonly masterRoot: string | undefined;
  readonly onAfterMutation: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const readFileRunner = useAtomQueryRunner(projectEnvironment.readFile, {
    label: "master inspector read file",
    reportFailure: false,
    refresh: true,
  });
  const readFileStable = useStableCallback(readFileRunner);
  const writeFile = useAtomCommand(projectEnvironment.writeFile, {
    label: "master inspector write file",
  });
  const deleteFile = useAtomCommand(projectEnvironment.deleteFile, {
    label: "master inspector delete file",
  });
  const ensureMaster = useAtomCommand(projectEnvironment.openMaster, {
    label: "master inspector reassemble agents",
    reportFailure: false,
  });

  const [refreshTick, setRefreshTick] = useState(0);
  const [saving, setSaving] = useState(false);
  const [principleContents, setPrincipleContents] = useState<Readonly<Record<string, string>>>({});
  const [constitutionContents, setConstitutionContents] = useState<string>("");
  const [loadedMemoryState, setLoadedMemoryState] = useState<{
    readonly key: string;
    readonly entries: ReadonlyArray<LoadedMemoryEntry>;
  }>({ key: "", entries: [] });

  const masterRoot = input.masterRoot;

  const memoryDirQuery = useEnvironmentQuery(
    masterRoot
      ? projectEnvironment.listEntries({
          environmentId: input.environmentId,
          input: { cwd: masterRoot, directoryPath: "memory" },
        })
      : null,
    messages,
  );
  const memoryIndexQuery = useEnvironmentQuery(
    masterRoot
      ? projectEnvironment.readFile({
          environmentId: input.environmentId,
          input: { cwd: masterRoot, relativePath: MEMORY_INDEX_PATH, allowMissing: true },
        })
      : null,
    messages,
  );

  const memoryFilesKey = (memoryDirQuery.data?.entries ?? [])
    .filter((entry) => entry.kind === "file" && entry.path.toLowerCase().endsWith(".md"))
    .map((entry) => entry.path)
    .join("\0");
  const memoryFetchKey = `${masterRoot ?? ""}\0${input.environmentId}\0${memoryFilesKey}\0${refreshTick}`;
  const principleFetchKey = `${masterRoot ?? ""}\0${input.environmentId}\0${refreshTick}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Master memory markdown files from the server filesystem when listing or refresh tick changes
  useEffect(() => {
    if (!masterRoot || memoryFilesKey.length === 0) return;
    let cancelled = false;
    void Promise.all(
      memoryFilesKey.split("\0").map((relativePath) =>
        readFileStable({
          environmentId: input.environmentId,
          input: { cwd: masterRoot, relativePath, allowMissing: true },
        }).then((result): LoadedMemoryEntry | null => {
          if (result._tag !== "Success" || result.value.exists === false) return null;
          return {
            relativePath,
            rawContents: result.value.contents,
            parsed: parseMasterMemoryMarkdown(result.value.contents, relativePath),
          };
        }),
      ),
    ).then((loaded) => {
      if (cancelled) return;
      const valid = loaded
        .filter((entry): entry is LoadedMemoryEntry => entry !== null)
        .toSorted((left, right) => {
          const diff =
            parseSortableDate(right.parsed.modified) - parseSortableDate(left.parsed.modified);
          return diff !== 0 ? diff : left.parsed.name.localeCompare(right.parsed.name);
        });
      setLoadedMemoryState({ key: memoryFetchKey, entries: valid });
    });
    return () => {
      cancelled = true;
    };
  }, [masterRoot, input.environmentId, memoryFilesKey, memoryFetchKey, readFileStable]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Master core principle files and read-only constitution from the server filesystem
  useEffect(() => {
    if (!masterRoot || principleFetchKey.length === 0) return;
    let cancelled = false;
    const paths = [...CORE_PRINCIPLES.map((spec) => spec.relativePath), CONSTITUTION_PATH];
    void Promise.all(
      paths.map((relativePath) =>
        readFileStable({
          environmentId: input.environmentId,
          input: { cwd: masterRoot, relativePath, allowMissing: true },
        }).then((result) => ({
          relativePath,
          contents:
            result._tag === "Success" && result.value.exists !== false ? result.value.contents : "",
        })),
      ),
    ).then((loaded) => {
      if (cancelled) return;
      const next: Record<string, string> = {};
      for (const item of loaded) {
        if (item.relativePath === CONSTITUTION_PATH) {
          setConstitutionContents(item.contents);
        } else {
          next[item.relativePath] = item.contents;
        }
      }
      setPrincipleContents(next);
    });
    return () => {
      cancelled = true;
    };
  }, [masterRoot, input.environmentId, principleFetchKey, readFileStable]);

  const refreshFiles = () => {
    memoryDirQuery.refresh();
    memoryIndexQuery.refresh();
    input.onAfterMutation();
    setRefreshTick((tick) => tick + 1);
  };

  const readFileText = async (relativePath: string): Promise<string | null> => {
    if (!masterRoot) return null;
    const result = await readFileStable({
      environmentId: input.environmentId,
      input: { cwd: masterRoot, relativePath, allowMissing: true },
    });
    return result._tag === "Success" && result.value.exists !== false ? result.value.contents : "";
  };

  const saveFile = (
    relativePath: string,
    contents: string,
    options: { readonly reassembleAgents: boolean; readonly onDone: () => void },
  ) => {
    if (!masterRoot) return;
    setSaving(true);
    void writeFile({
      environmentId: input.environmentId,
      input: { cwd: masterRoot, relativePath, contents },
    })
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          toastManager.add({
            type: "error",
            title: gt`Could not save changes`,
            description: thrownErrorMessage(squashAtomCommandFailure(result)),
          });
          return;
        }
        if (options.reassembleAgents) {
          void ensureMaster({ environmentId: input.environmentId, input: {} });
          toastManager.add({ type: "success", title: gt`Saved and applied immediately` });
        } else {
          toastManager.add({ type: "success", title: gt`Saved` });
        }
        refreshFiles();
        options.onDone();
      })
      .finally(() => {
        setSaving(false);
      });
  };

  const removeFile = (
    relativePath: string,
    displayName: string,
    options: { readonly reassembleAgents: boolean; readonly onDone: () => void },
  ) => {
    if (!masterRoot) return;
    void (
      requestConfirmDialog(gt`Delete "${displayName}"? This removes ${relativePath} from Master.`, {
        variant: "destructive",
      }) ?? Promise.resolve(true)
    ).then((confirmed) => {
      if (!confirmed) return;
      setSaving(true);
      void deleteFile({
        environmentId: input.environmentId,
        input: { cwd: masterRoot, relativePath },
      })
        .then((result) => {
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            toastManager.add({
              type: "error",
              title: gt`Could not delete file`,
              description: thrownErrorMessage(squashAtomCommandFailure(result)),
            });
            return;
          }
          if (options.reassembleAgents) {
            void ensureMaster({ environmentId: input.environmentId, input: {} });
          }
          toastManager.add({ type: "success", title: gt`Deleted` });
          refreshFiles();
          options.onDone();
        })
        .finally(() => {
          setSaving(false);
        });
    });
  };

  return {
    saving,
    principleContents,
    constitutionContents,
    memoryEntries: masterRoot && memoryFilesKey.length > 0 ? loadedMemoryState.entries : [],
    memoryIndexContents:
      memoryIndexQuery.data?.exists !== false ? (memoryIndexQuery.data?.contents ?? "") : "",
    readFileText,
    saveFile,
    removeFile,
  };
}
