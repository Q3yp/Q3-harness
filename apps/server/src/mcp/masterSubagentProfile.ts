import { mergeThreadToolOverrides, type ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { MasterSubagentEntry } from "@t3tools/contracts/master";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as MasterAssistantService from "../workspace/MasterAssistantService.ts";
import * as MasterCatalogService from "../workspace/MasterCatalogService.ts";

export const isMasterProjectId = (
  projectId: ProjectId,
  capturedMasterAssistant?: MasterAssistantService.MasterAssistantService["Service"],
): Effect.Effect<boolean> =>
  capturedMasterAssistant !== undefined
    ? capturedMasterAssistant.isMasterProject(projectId)
    : Effect.serviceOption(MasterAssistantService.MasterAssistantService).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed(false),
            onSome: (masterAssistant) => masterAssistant.isMasterProject(projectId),
          }),
        ),
      );

export const assertNotMasterProject = (
  projectId: ProjectId,
  message: string,
  capturedMasterAssistant?: MasterAssistantService.MasterAssistantService["Service"],
): Effect.Effect<void, OrchestratorMcpFailure> =>
  isMasterProjectId(projectId, capturedMasterAssistant).pipe(
    Effect.flatMap((isMaster) =>
      isMaster
        ? Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }))
        : Effect.void,
    ),
  );

export const loadMasterSubagentProfile = (
  slug: string | undefined,
  capturedMasterCatalog?: MasterCatalogService.MasterCatalogService["Service"],
): Effect.Effect<MasterSubagentEntry | undefined, OrchestratorMcpFailure> => {
  if (slug === undefined) return Effect.undefined;
  return Effect.gen(function* () {
    const masterCatalog =
      capturedMasterCatalog ??
      Option.getOrUndefined(yield* Effect.serviceOption(MasterCatalogService.MasterCatalogService));
    if (masterCatalog === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Custom subagent "${slug}" is unavailable on this server.`,
      });
    }
    const profile = Option.getOrUndefined(yield* masterCatalog.getSubagent(slug));
    if (profile === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Custom subagent "${slug}" was not found under Master subagents/.`,
      });
    }
    return profile;
  });
};

export function clampSubagentProfileRuntimeMode(
  profile: MasterSubagentEntry | undefined,
  ceiling: RuntimeMode,
): RuntimeMode | undefined {
  const requested = profile?.runtimeMode;
  if (requested === undefined) return undefined;
  return isRuntimeModeAbove(requested, ceiling) ? ceiling : requested;
}

export function applySubagentProfileToModelSelection(input: {
  readonly requested: ModelSelection | undefined;
  readonly profile: MasterSubagentEntry | undefined;
  readonly fallbackInstanceId: ProviderInstanceId | undefined;
}): ModelSelection | undefined {
  const { requested, profile, fallbackInstanceId } = input;
  if (requested !== undefined || profile?.model === undefined) {
    return requested;
  }
  const instanceId = profile.providerInstanceId ?? fallbackInstanceId;
  if (instanceId === undefined) return undefined;
  return {
    instanceId,
    model: profile.model,
    ...(profile.options === undefined ? {} : { options: profile.options }),
  };
}

export function applySubagentProfileToDelegationTarget(
  target: OrchestratorMcpDelegateTaskInput["target"],
  profile: MasterSubagentEntry | undefined,
): OrchestratorMcpDelegateTaskInput["target"] {
  if (profile === undefined) return target;
  return {
    ...(profile.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: profile.providerInstanceId }),
    ...(profile.model === undefined ? {} : { model: profile.model }),
    ...(profile.options === undefined ? {} : { options: profile.options }),
    ...target,
  };
}

export function mergeSubagentProfileToolOverrides(
  callerToolOverrides: ThreadToolOverrides | undefined,
  profile: MasterSubagentEntry | undefined,
): ThreadToolOverrides | undefined {
  return mergeThreadToolOverrides(callerToolOverrides, profile?.tools);
}
