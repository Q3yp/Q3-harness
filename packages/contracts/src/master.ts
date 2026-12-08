import * as Schema from "effect/Schema";

import { ThreadToolOverrides } from "./agentTools.ts";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderOptionSelections } from "./model.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const MasterCatalogSlug = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type MasterCatalogSlug = typeof MasterCatalogSlug.Type;

export const MasterChangeHistoryKind = Schema.Literals(["dream", "edit", "turn"]);
export type MasterChangeHistoryKind = typeof MasterChangeHistoryKind.Type;

export const MasterChangeFileStatus = Schema.Literals(["added", "modified", "deleted"]);
export type MasterChangeFileStatus = typeof MasterChangeFileStatus.Type;

export const MasterChangeFileDiff = Schema.Struct({
  path: TrimmedNonEmptyString,
  status: MasterChangeFileStatus,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  patch: Schema.String,
});
export type MasterChangeFileDiff = typeof MasterChangeFileDiff.Type;

export const MasterChangeHistoryEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: MasterChangeHistoryKind,
  createdAt: IsoDateTime,
  threadId: Schema.optional(ThreadId),
  runId: Schema.optional(RunId),
  summary: Schema.optional(Schema.String),
  files: Schema.Array(MasterChangeFileDiff),
});
export type MasterChangeHistoryEntry = typeof MasterChangeHistoryEntry.Type;

export const MasterListChangeHistoryInput = Schema.Struct({
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});
export type MasterListChangeHistoryInput = typeof MasterListChangeHistoryInput.Type;

export const MasterListChangeHistoryResult = Schema.Struct({
  entries: Schema.Array(MasterChangeHistoryEntry),
});
export type MasterListChangeHistoryResult = typeof MasterListChangeHistoryResult.Type;

export const MasterSubagentIsolation = Schema.Literals(["shared", "worktree"]);
export type MasterSubagentIsolation = typeof MasterSubagentIsolation.Type;

export const MasterSubagentEntry = Schema.Struct({
  slug: MasterCatalogSlug,
  relativePath: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.String,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  model: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(ProviderOptionSelections),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  isolation: Schema.optional(MasterSubagentIsolation),
  readOnly: Schema.optional(Schema.Boolean),
  tools: Schema.optional(ThreadToolOverrides),
  body: Schema.String,
  modifiedAt: Schema.optional(IsoDateTime),
});
export type MasterSubagentEntry = typeof MasterSubagentEntry.Type;

export const MasterWorkflowEntry = Schema.Struct({
  slug: MasterCatalogSlug,
  relativePath: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.String,
  subagents: Schema.optional(Schema.Array(MasterCatalogSlug)),
  appliesTo: Schema.optional(Schema.String),
  body: Schema.String,
  modifiedAt: Schema.optional(IsoDateTime),
});
export type MasterWorkflowEntry = typeof MasterWorkflowEntry.Type;

export const MasterListCatalogInput = Schema.Struct({});
export type MasterListCatalogInput = typeof MasterListCatalogInput.Type;

export const MasterListCatalogResult = Schema.Struct({
  subagents: Schema.Array(MasterSubagentEntry),
  workflows: Schema.Array(MasterWorkflowEntry),
});
export type MasterListCatalogResult = typeof MasterListCatalogResult.Type;

export class MasterError extends Schema.TaggedError<MasterError>()("MasterError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
