import {
  AuthFilesystemReadScope,
  type EnvironmentId,
  type MasterChangeHistoryEntry,
  type MasterSubagentEntry,
  type MasterWorkflowEntry,
} from "@t3tools/contracts";

import { filesystemEnvironment } from "./filesystem";
import { useEnvironmentQuery } from "./query";
import { useEnvironmentScope } from "./session";

const EMPTY_CATALOG = {
  subagents: [] as ReadonlyArray<MasterSubagentEntry>,
  workflows: [] as ReadonlyArray<MasterWorkflowEntry>,
};

const EMPTY_HISTORY = {
  entries: [] as ReadonlyArray<MasterChangeHistoryEntry>,
};

const EMPTY_CATALOG_INPUT = {} as const;
const DEFAULT_HISTORY_INPUT = { limit: 24 } as const;

export function useEnvironmentMasterCatalog(environmentId: EnvironmentId | null) {
  const canReadFilesystem = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const query = useEnvironmentQuery(
    environmentId === null || !canReadFilesystem
      ? null
      : filesystemEnvironment.listMasterCatalog({
          environmentId,
          input: EMPTY_CATALOG_INPUT,
        }),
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

export function useEnvironmentMasterChangeHistory(environmentId: EnvironmentId | null) {
  const canReadFilesystem = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const query = useEnvironmentQuery(
    environmentId === null || !canReadFilesystem
      ? null
      : filesystemEnvironment.listMasterChangeHistory({
          environmentId,
          input: DEFAULT_HISTORY_INPUT,
        }),
  );
  return {
    entries: query.data?.entries ?? EMPTY_HISTORY.entries,
    error: query.error,
    isPending: query.isPending,
    isSuccess: query.isSuccess,
    refresh: query.refresh,
  };
}
