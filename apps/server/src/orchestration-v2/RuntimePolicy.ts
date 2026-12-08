import {
  isRuntimeModeAbove,
  managedRuntimeModeCeilingMessage,
  ModelSelection,
  OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentWorkspaceService from "../workspace/AgentWorkspaceService.ts";
import * as MasterAssistantService from "../workspace/MasterAssistantService.ts";
import * as MasterCatalogService from "../workspace/MasterCatalogService.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";

export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

/**
 * A turn would start in a mode above the policy's ceiling. The orchestrator refuses those when
 * they are dispatched; this catches the ones it never saw, such as a run resumed after a restart
 * on a thread whose mode predates the policy.
 */
export class RuntimePolicyAboveCeilingError extends Schema.TaggedError<RuntimePolicyAboveCeilingError>()(
  "RuntimePolicyAboveCeilingError",
  {
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    return `${managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode)} Switch this thread's mode to continue.`;
  }
}

export const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

export const RuntimePolicyV2Error = Schema.Union([
  RuntimePolicyResolveError,
  RuntimePolicyAboveCeilingError,
]);
export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

export interface RuntimePolicyV2Shape {
  readonly resolve: (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterV2RuntimePolicy, RuntimePolicyV2Error>;
}

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Shape>()(
  "t3/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

const refuseAboveCeiling = (
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
  thread: OrchestrationV2AppThread,
) => {
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  return managedPolicy !== undefined &&
    maxRuntimeMode !== undefined &&
    isRuntimeModeAbove(thread.runtimeMode, maxRuntimeMode)
    ? Effect.fail(
        new RuntimePolicyAboveCeilingError({
          threadId: thread.id,
          runtimeMode: thread.runtimeMode,
          maxRuntimeMode,
          organization: managedPolicy.organization,
        }),
      )
    : Effect.void;
};

/** Lays the policy's ceiling over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingCeiling: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinCeiling")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        return yield* base.resolve(input);
      }),
    });
  }),
);

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
  | WorkspaceFolders.WorkspaceFolders
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const agentWorkspaceService = Option.getOrUndefined(
      yield* Effect.serviceOption(AgentWorkspaceService.AgentWorkspaceService),
    );
    const masterAssistantService = Option.getOrUndefined(
      yield* Effect.serviceOption(MasterAssistantService.MasterAssistantService),
    );
    const masterCatalogService = Option.getOrUndefined(
      yield* Effect.serviceOption(MasterCatalogService.MasterCatalogService),
    );
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    // The same ceiling the orchestrator enforces, fixed for the server's life.
    const { managedPolicy } = serverSettings;
    const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        const supportedRuntimeModes =
          instance === undefined
            ? undefined
            : (yield* instance.snapshot.getSnapshot).supportedRuntimeModes;
        const activeWorkspace = input.thread.activeWorkspace ?? null;
        let projectWorkspaceRoot: string | undefined;
        let cwd: string;
        if (activeWorkspace !== null) {
          cwd = activeWorkspace.path;
        } else if (input.thread.worktreePath !== null) {
          cwd = input.thread.worktreePath;
          if (agentWorkspaceService !== undefined) {
            projectWorkspaceRoot = Option.getOrUndefined(
              yield* projects.get(input.thread.projectId).pipe(
                Effect.map(Option.map((project) => project.workspaceRoot)),
                Effect.orElseSucceed(() => Option.none<string>()),
              ),
            );
          }
        } else {
          projectWorkspaceRoot = yield* projects.get(input.thread.projectId).pipe(
            Effect.mapError(
              (cause) =>
                new RuntimePolicyResolveError({
                  projectId: input.thread.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  cause,
                }),
            ),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new RuntimePolicyResolveError({
                      projectId: input.thread.projectId,
                      providerInstanceId: input.modelSelection.instanceId,
                      cause: "Project not found.",
                    }),
                  ),
                onSome: (project) => Effect.succeed(project.workspaceRoot),
              }),
            ),
          );
          cwd = projectWorkspaceRoot;
        }
        // The turn can still run in its own cwd, as a single-folder thread does.
        const workspace =
          input.thread.activeWorkspace != null
            ? undefined
            : yield* workspaceFolders
                .forThread({
                  projectId: input.thread.projectId,
                  worktreePath: input.thread.worktreePath,
                })
                .pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning(
                      "Could not resolve the thread's tracked folders.",
                      cause,
                    ).pipe(Effect.as(undefined)),
                  ),
                );
        // Delegated child threads must never inherit the parent's Master Constitution.
        const isMasterAssistant =
          input.thread.lineage.relationshipToParent !== "subagent" &&
          activeWorkspace === null &&
          masterAssistantService !== undefined &&
          (yield* masterAssistantService.isMasterPath(cwd).pipe(Effect.orElseSucceed(() => false)));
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
                  ...(subagent.runtimeMode === undefined
                    ? {}
                    : { runtimeMode: subagent.runtimeMode }),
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
                  cwd,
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
        return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
          interactionMode: input.thread.interactionMode,
          cwd,
          ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
          ...(workspace === undefined || workspace.folders.length === 0 ? {} : { workspace }),
          ...(isMasterAssistant
            ? {
                masterAssistant: {
                  path: cwd,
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
        });
      }),
    });
  }),
);

export function layerWithOverride(
  override: RuntimePolicyV2Override,
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy) =>
              ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                ...policy,
                ...(override.cwd === undefined ? {} : { cwd: override.cwd }),
                ...(override.approvalPolicy === undefined
                  ? {}
                  : { approvalPolicy: override.approvalPolicy }),
                ...(override.sandboxPolicy === undefined
                  ? {}
                  : { sandboxPolicy: override.sandboxPolicy }),
                ...(override.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: override.reasoningEffort }),
              }),
            ),
          ),
      } satisfies RuntimePolicyV2Shape;
    }),
  );
}
