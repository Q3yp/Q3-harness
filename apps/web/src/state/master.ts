import { useAtomValue } from "@effect/atom-react";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MasterChangeHistoryEntry,
  MasterSubagentEntry,
  MasterWorkflowEntry,
} from "@t3tools/contracts/master";
import * as Atom from "effect/reactivity/Atom";

import { filesystemEnvironment } from "./filesystem";
import { useEnvironmentQuery } from "./query";
import { useEnvironmentScope } from "./session";

const ZERO_MASTER_STATE_REVISION_ATOM = Atom.make(0);

const EMPTY_CATALOG = {
  subagents: [] as ReadonlyArray<MasterSubagentEntry>,
  workflows: [] as ReadonlyArray<MasterWorkflowEntry>,
};

const EMPTY_HISTORY = {
  entries: [] as ReadonlyArray<MasterChangeHistoryEntry>,
};

const EMPTY_CATALOG_INPUT = {} as const;
const DEFAULT_HISTORY_INPUT = { limit: 100 } as const;

export type MasterStateMountScope = "master-brain" | "attachments-switcher";

export function useEnvironmentMasterCatalog(
  environmentId: EnvironmentId | null,
  mountScope?: MasterStateMountScope,
) {
  const canReadFilesystem = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const query = useEnvironmentQuery(
    environmentId === null || !canReadFilesystem
      ? null
      : filesystemEnvironment.listMasterCatalog(
          {
            environmentId,
            input: EMPTY_CATALOG_INPUT,
          },
          mountScope,
        ),
  );
  return {
    subagents: query.data?.subagents ?? EMPTY_CATALOG.subagents,
    workflows: query.data?.workflows ?? EMPTY_CATALOG.workflows,
    error: query.error,
    isPending: query.isPending,
    isSuccess: query.isSuccess,
    refresh: query.refresh,
  };
}

export function useEnvironmentMasterStateRevision(environmentId: EnvironmentId | null): number {
  const canReadFilesystem = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  return useAtomValue(
    environmentId === null || !canReadFilesystem
      ? ZERO_MASTER_STATE_REVISION_ATOM
      : filesystemEnvironment.masterStateRevision(environmentId),
  );
}

export function useEnvironmentMasterChangeHistory(
  environmentId: EnvironmentId | null,
  mountScope?: MasterStateMountScope,
) {
  const canReadFilesystem = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const query = useEnvironmentQuery(
    environmentId === null || !canReadFilesystem
      ? null
      : filesystemEnvironment.listMasterChangeHistory(
          {
            environmentId,
            input: DEFAULT_HISTORY_INPUT,
          },
          mountScope,
        ),
  );
  return {
    entries: query.data?.entries ?? EMPTY_HISTORY.entries,
    error: query.error,
    isPending: query.isPending,
    isSuccess: query.isSuccess,
    refresh: query.refresh,
  };
}
