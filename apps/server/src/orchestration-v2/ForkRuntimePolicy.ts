import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as AgentWorkspaceService from "../workspace/AgentWorkspaceService.ts";
import * as MasterAssistantService from "../workspace/MasterAssistantService.ts";
import * as MasterCatalogService from "../workspace/MasterCatalogService.ts";
import type * as ProjectStore from "./ProjectStore.ts";

export interface ForkRuntimePolicyServices {
  readonly agentWorkspaceService:
    | AgentWorkspaceService.AgentWorkspaceService["Service"]
    | undefined;
  readonly masterAssistantService:
    | MasterAssistantService.MasterAssistantService["Service"]
    | undefined;
  readonly masterCatalogService: MasterCatalogService.MasterCatalogService["Service"] | undefined;
}

export const acquireForkRuntimePolicyServices = Effect.gen(function* () {
  const agentWorkspaceService = Option.getOrUndefined(
    yield* Effect.serviceOption(AgentWorkspaceService.AgentWorkspaceService),
  );
  const masterAssistantService = Option.getOrUndefined(
    yield* Effect.serviceOption(MasterAssistantService.MasterAssistantService),
  );
  const masterCatalogService = Option.getOrUndefined(
    yield* Effect.serviceOption(MasterCatalogService.MasterCatalogService),
  );
  return {
    agentWorkspaceService,
    masterAssistantService,
    masterCatalogService,
  } satisfies ForkRuntimePolicyServices;
});

export interface ForkRuntimePolicyFields {
  readonly masterAssistant?: ProviderAdapter.ProviderAdapterRuntimePolicy["masterAssistant"];
  readonly masterAttachments?: ProviderAdapter.ProviderAdapterRuntimePolicy["masterAttachments"];
  readonly agentWorkspaces?: ProviderAdapter.ProviderAdapterRuntimePolicy["agentWorkspaces"];
}

export const resolveForkRuntimePolicyFields = Effect.fn("ForkRuntimePolicy.resolve")(
  function* (input: {
    readonly services: ForkRuntimePolicyServices;
    readonly projects: ProjectStore.ProjectStoreV2["Service"];
    readonly thread: OrchestrationV2AppThread;
    readonly cwd: string;
    readonly projectWorkspaceRoot: string | undefined;
  }): Effect.fn.Return<ForkRuntimePolicyFields> {
    const { agentWorkspaceService, masterAssistantService, masterCatalogService } = input.services;
    const activeWorkspace = input.thread.activeWorkspace ?? null;

    let projectWorkspaceRoot = input.projectWorkspaceRoot;
    if (
      projectWorkspaceRoot === undefined &&
      activeWorkspace === null &&
      input.thread.worktreePath !== null &&
      agentWorkspaceService !== undefined
    ) {
      projectWorkspaceRoot = Option.getOrUndefined(
        yield* input.projects.get(input.thread.projectId).pipe(
          Effect.map(Option.map((project) => project.workspaceRoot)),
          Effect.orElseSucceed(() => Option.none<string>()),
        ),
      );
    }

    // Delegated child threads must never inherit the parent's Master Constitution.
    const isMasterAssistant =
      input.thread.lineage.relationshipToParent !== "subagent" &&
      activeWorkspace === null &&
      masterAssistantService !== undefined &&
      (yield* masterAssistantService
        .isMasterPath(input.cwd)
        .pipe(Effect.orElseSucceed(() => false)));
    const masterConstitution =
      isMasterAssistant && masterAssistantService !== undefined
        ? Option.getOrUndefined(
            yield* masterAssistantService.readConstitution.pipe(
              Effect.orElseSucceed(() => Option.none()),
            ),
          )
        : undefined;
    const masterAgents =
      isMasterAssistant && masterAssistantService !== undefined
        ? Option.getOrUndefined(
            yield* masterAssistantService.assembleAgentsMd.pipe(
              Effect.orElseSucceed(() => Option.none()),
            ),
          )
        : undefined;

    const resolvedAttachments =
      masterCatalogService === undefined
        ? undefined
        : yield* masterCatalogService.resolveThreadAttachments({
            attachedWorkflows: input.thread.attachedWorkflows,
            attachedSubagents: input.thread.attachedSubagents,
            subagentProfile: input.thread.subagentProfile,
            includeCatalogIndex: isMasterAssistant,
          });
    const hasMasterAttachments =
      resolvedAttachments !== undefined &&
      (resolvedAttachments.workflows.length > 0 ||
        resolvedAttachments.subagents.length > 0 ||
        resolvedAttachments.subagentProfile !== null ||
        resolvedAttachments.catalogIndex !== undefined);
    const masterAttachments: ProviderAdapter.ProviderAdapterV2MasterAttachments | undefined =
      hasMasterAttachments
        ? {
            workflows: resolvedAttachments.workflows.map((workflow) => ({
              slug: workflow.slug,
              name: workflow.name,
              description: workflow.description,
              relativePath: workflow.relativePath,
              body: workflow.body,
              ...(workflow.subagents === undefined ? {} : { subagents: workflow.subagents }),
            })),
            subagents: resolvedAttachments.subagents.map((subagent) => ({
              slug: subagent.slug,
              name: subagent.name,
              description: subagent.description,
              relativePath: subagent.relativePath,
              ...(subagent.model === undefined ? {} : { model: subagent.model }),
              ...(subagent.runtimeMode === undefined ? {} : { runtimeMode: subagent.runtimeMode }),
              ...(subagent.interactionMode === undefined
                ? {}
                : { interactionMode: subagent.interactionMode }),
              ...(subagent.isolation === undefined ? {} : { isolation: subagent.isolation }),
              ...(subagent.readOnly === undefined ? {} : { readOnly: subagent.readOnly }),
            })),
            subagentProfile:
              resolvedAttachments.subagentProfile === null
                ? null
                : {
                    slug: resolvedAttachments.subagentProfile.slug,
                    name: resolvedAttachments.subagentProfile.name,
                    description: resolvedAttachments.subagentProfile.description,
                    relativePath: resolvedAttachments.subagentProfile.relativePath,
                    body: resolvedAttachments.subagentProfile.body,
                    ...(resolvedAttachments.subagentProfile.readOnly === undefined
                      ? {}
                      : { readOnly: resolvedAttachments.subagentProfile.readOnly }),
                  },
            ...(resolvedAttachments.catalogIndex === undefined
              ? {}
              : { catalogIndex: resolvedAttachments.catalogIndex }),
          }
        : undefined;

    const runtimeWorkspaceCatalog =
      agentWorkspaceService === undefined
        ? undefined
        : yield* agentWorkspaceService
            .resolveRuntimeCatalog({
              activeWorkspaceName: activeWorkspace?.name ?? null,
              projectWorkspaceRoot: projectWorkspaceRoot ?? null,
              cwd: input.cwd,
              skipGoverning: isMasterAssistant,
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not read Agent Workspaces catalog.", cause).pipe(
                  Effect.as(undefined),
                ),
              ),
            );
    const governingWorkspace =
      runtimeWorkspaceCatalog?.governingWorkspace == null
        ? undefined
        : {
            name: runtimeWorkspaceCatalog.governingWorkspace.workspace.name,
            path: runtimeWorkspaceCatalog.governingWorkspace.workspace.path,
            source: runtimeWorkspaceCatalog.governingWorkspace.source,
            instructions: runtimeWorkspaceCatalog.governingWorkspace.instructions,
          };
    const hasAgentWorkspaces =
      (runtimeWorkspaceCatalog !== undefined &&
        (runtimeWorkspaceCatalog.workspaces.length > 0 ||
          runtimeWorkspaceCatalog.errors.length > 0)) ||
      activeWorkspace !== null ||
      governingWorkspace !== undefined;

    return {
      ...(isMasterAssistant
        ? {
            masterAssistant: {
              path: input.cwd,
              ...(masterConstitution === undefined
                ? {}
                : {
                    constitutionPath: masterConstitution.path,
                    constitution: masterConstitution.content,
                  }),
              ...(masterAgents === undefined || masterAgents.body.length === 0
                ? {}
                : {
                    agentsPath: masterAgents.path,
                    agentsInstructions: masterAgents.body,
                  }),
            },
          }
        : {}),
      ...(masterAttachments === undefined ? {} : { masterAttachments }),
      ...(hasAgentWorkspaces
        ? {
            agentWorkspaces: {
              workspaces: runtimeWorkspaceCatalog?.workspaces ?? [],
              errors: runtimeWorkspaceCatalog?.errors ?? [],
              activeWorkspace,
              ...(governingWorkspace === undefined ? {} : { governingWorkspace }),
            },
          }
        : {}),
    };
  },
);
