import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type ManagedPolicySummary,
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { acpPermissionDisposition } from "@t3tools/provider-acp/server/clientPolicy";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as AgentWorkspaceService from "../workspace/AgentWorkspaceService.ts";
import * as MasterAssistantService from "../workspace/MasterAssistantService.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const projectId = ProjectId.make("project:runtime-policy");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
  readonly activeWorkspace?: OrchestrationV2AppThread["activeWorkspace"];
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    ...(input.activeWorkspace === undefined ? {} : { activeWorkspace: input.activeWorkspace }),
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const grokInstanceId = ProviderInstanceId.make("grok");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
  [antigravityInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
]);
const providerInstanceFor = (instanceId: ProviderInstanceId) =>
  ({
    snapshot: {
      getSnapshot: Effect.succeed({
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  }) as ProviderInstance;

const noWorkspace = { folders: [], extraRoots: [] };
const trackedWorkspace = {
  folders: [
    { name: "api", path: "/project-root/api", isGitRepository: true },
    { name: "docs", path: "/elsewhere/docs", isGitRepository: false },
  ],
  extraRoots: ["/elsewhere/docs"],
};

const layerWorkspaceFoldersTest = Layer.mock(WorkspaceFolders.WorkspaceFolders)({
  forThread: (input) =>
    Effect.succeed(input.worktreePath === null ? trackedWorkspace : noWorkspace),
});

const layerWithPolicy = (
  policy?: ManagedPolicySummary,
  layerWorkspaceFolders: Layer.Layer<WorkspaceFolders.WorkspaceFolders> = layerWorkspaceFoldersTest,
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest({}, policy)),
    Layer.provide(layerWorkspaceFolders),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: () =>
          Effect.succeedSome({
            projectId,
            title: "Project",
            workspaceRoot: "/project-root",
            defaultModelSelection: null,
            defaultThreadEnvMode: null,
            hasCustomTitle: false,
            autoPull: false,
            faviconPath: null,
            projectIcon: null,
            scripts: [],
            trackedFolders: [],
            pinnedAt: null,
            archivedAt: null,
            createdAt: "2026-06-21T00:00:00.000Z",
            updatedAt: "2026-06-21T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
    ),
  );

const layerTest = layerWithPolicy();

// The real folder resolution over a recorded task folder, for a project that tracks `/tracked/api`.
const layerTaskFolderStore = TaskFolderStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(NodeServices.layer),
);
const layerTaskFolderPolicy = layerWithPolicy(
  undefined,
  WorkspaceFolders.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerTaskFolderStore,
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              workspaceRoot: "/project-root",
              trackedFolders: [{ name: "api", path: "/tracked/api" }],
            } as never),
        }),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  ),
).pipe(Layer.provideMerge(layerTaskFolderStore));

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("asks for Antigravity command approval when a stored Auto thread falls back", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: null, runtimeMode }),
          modelSelection: { instanceId: antigravityInstanceId, model: "test-model" },
        });
      const request = {
        sessionId: "session-1",
        toolCall: { toolCallId: "command-1", title: "Run command", kind: "execute" as const },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" as const }],
      };
      const auto = yield* resolve("auto");
      assert.equal(auto.runtimeMode, "approval-required");
      assert.equal(acpPermissionDisposition(auto, request), "ask");
      assert.equal(acpPermissionDisposition(yield* resolve("auto-accept-edits"), request), "ask");
      assert.equal(acpPermissionDisposition(yield* resolve("full-access"), request), "allow");
    }),
  );

  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );

  it.effect("carries tracked folders only for a thread in the project's own checkout", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (worktreePath: string | null) =>
        policy.resolve({ thread: makeThread({ now, worktreePath }), modelSelection });

      assert.deepEqual((yield* resolve(null)).workspace, trackedWorkspace);
      assert.notProperty(yield* resolve("/work"), "workspace");
    }),
  );
});

it.layer(layerTaskFolderPolicy)("RuntimePolicyV2 in a task folder", (it) => {
  it.effect("reaches the task folder's worktrees, never the checkouts they were made from", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const taskFolders = yield* TaskFolderStore.TaskFolderStore;
      const worktreePath = "/worktrees/task/project-root";
      yield* taskFolders.put({
        root: "/worktrees/task",
        projectId,
        projectRoot: "/project-root",
        anchor: "/",
        projectPath: worktreePath,
        projectIsWorktree: true,
        repositories: [
          {
            repositoryPath: "/tracked/api",
            worktreePath: "/worktrees/task/tracked/api",
            name: "api",
          },
        ],
      });

      const { workspace } = yield* policy.resolve({
        thread: makeThread({ now: yield* DateTime.now, worktreePath }),
        modelSelection,
      });

      assert.deepEqual(
        { folders: workspace?.folders.map((folder) => folder.path), roots: workspace?.extraRoots },
        { folders: ["/worktrees/task/tracked/api"], roots: ["/worktrees/task/tracked/api"] },
      );
    }),
  );
});

it.layer(
  layerWithPolicy({
    organization: "Example Corp",
    lockedSettings: [],
    limits: { maxRuntimeMode: "auto-accept-edits" },
  }),
)("RuntimePolicyV2 under a runtime mode ceiling", (it) => {
  it.effect("refuses to start a turn above the ceiling, such as one resumed after a restart", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: "/work", runtimeMode }),
          modelSelection,
        });

      const refused = yield* resolve("full-access").pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyAboveCeilingError");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      const allowed = yield* resolve("auto-accept-edits");
      assert.equal(allowed.runtimeMode, "auto-accept-edits");
      assert.equal(allowed.maxRuntimeMode, "auto-accept-edits");
    }),
  );
});

it.effect(
  "inherits parent Agent Workspace AGENTS.md for sub-projects and worktrees without overriding cwd, prefers activeWorkspace, and skips Master threads",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rp-workspace-" });
      const codingWorkspace = path.join(root, "coding");
      const writingWorkspace = path.join(root, "writing");
      const childProject = path.join(codingWorkspace, "barn-planner");
      const worktreeDir = path.join(root, ".t3", "worktrees", "barn-planner", "feat-1");
      const masterDir = path.join(codingWorkspace, "master-nested");

      for (const dir of [codingWorkspace, writingWorkspace, childProject, worktreeDir, masterDir]) {
        yield* fs.makeDirectory(dir, { recursive: true });
      }
      yield* fs.writeFileString(
        path.join(codingWorkspace, "AGENTS.md"),
        "---\nname: coding\ndescription: Coding workspace.\n---\n\n# Coding Rules\nAlways run typecheck.\n",
      );
      yield* fs.writeFileString(
        path.join(writingWorkspace, "AGENTS.md"),
        "---\nname: writing\ndescription: Writing workspace.\n---\n\n# Writing Rules\nKeep prose crisp.\n",
      );

      let currentProjectRoot = childProject;
      const agentWorkspaceLayer = AgentWorkspaceService.layer.pipe(
        Layer.provide(ServerConfig.layerTest(root, { prefix: "t3-rp-ws-state-" })),
        Layer.provide(NodeServices.layer),
      );
      const runtimeLayer = RuntimePolicy.layerFromProjectStore.pipe(
        Layer.provideMerge(agentWorkspaceLayer),
        Layer.provide(ServerSettings.layerTest({})),
        Layer.provide(
          Layer.mock(WorkspaceFolders.WorkspaceFolders)({
            forThread: () => Effect.succeed(noWorkspace),
          }),
        ),
        Layer.provide(
          Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
            getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
            listInstances: Effect.succeed([]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.never,
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({
                projectId,
                title: "Barn Planner",
                workspaceRoot: currentProjectRoot,
                defaultModelSelection: null,
                defaultThreadEnvMode: null,
                hasCustomTitle: false,
                autoPull: false,
                faviconPath: null,
                projectIcon: null,
                scripts: [],
                trackedFolders: [],
                pinnedAt: null,
                archivedAt: null,
                createdAt: "2026-06-21T00:00:00.000Z",
                updatedAt: "2026-06-21T00:00:00.000Z",
                deletedAt: null,
              }),
          }),
        ),
        Layer.provide(
          Layer.mock(MasterAssistantService.MasterAssistantService)({
            isMasterPath: (candidate) => Effect.succeed(candidate === masterDir),
            readConstitution: Effect.succeedNone,
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const workspaces = yield* AgentWorkspaceService.AgentWorkspaceService;
        const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
        const regCoding = yield* workspaces.register(codingWorkspace);
        const regWriting = yield* workspaces.register(writingWorkspace);
        const now = yield* DateTime.now;

        // 1. Sub-project inherits parent workspace AGENTS.md while keeping cwd on the child repo.
        const childResolved = yield* runtimePolicy.resolve({
          thread: makeThread({ now, worktreePath: null }),
          modelSelection,
        });
        assert.equal(childResolved.cwd, childProject);
        assert.isNull(childResolved.agentWorkspaces?.activeWorkspace);
        assert.equal(childResolved.agentWorkspaces?.governingWorkspace?.name, "coding");
        assert.equal(
          childResolved.agentWorkspaces?.governingWorkspace?.path,
          regCoding.workspace.path,
        );
        assert.include(
          childResolved.agentWorkspaces?.governingWorkspace?.instructions ?? "",
          "Always run typecheck.",
        );

        // 2. Worktree outside the parent workspace directory still matches via project.workspaceRoot
        //    and keeps cwd strictly on the worktree path.
        const worktreeResolved = yield* runtimePolicy.resolve({
          thread: makeThread({ now, worktreePath: worktreeDir }),
          modelSelection,
        });
        assert.equal(worktreeResolved.cwd, worktreeDir);
        assert.isNull(worktreeResolved.agentWorkspaces?.activeWorkspace);
        assert.equal(worktreeResolved.agentWorkspaces?.governingWorkspace?.name, "coding");
        assert.equal(
          worktreeResolved.agentWorkspaces?.governingWorkspace?.path,
          regCoding.workspace.path,
        );
        assert.include(
          worktreeResolved.agentWorkspaces?.governingWorkspace?.instructions ?? "",
          "Always run typecheck.",
        );

        // 3. Explicit activeWorkspace takes priority over parent auto-match and preserves active cwd.
        const activeResolved = yield* runtimePolicy.resolve({
          thread: makeThread({
            now,
            worktreePath: worktreeDir,
            activeWorkspace: { name: regWriting.workspace.name, path: regWriting.workspace.path },
          }),
          modelSelection,
        });
        assert.equal(activeResolved.cwd, regWriting.workspace.path);
        assert.equal(activeResolved.agentWorkspaces?.governingWorkspace?.name, "writing");
        assert.include(
          activeResolved.agentWorkspaces?.governingWorkspace?.instructions ?? "",
          "Keep prose crisp.",
        );

        // 4. Master assistant thread never inherits a parent workspace even if nested under one.
        currentProjectRoot = masterDir;
        const masterResolved = yield* runtimePolicy.resolve({
          thread: makeThread({ now, worktreePath: null }),
          modelSelection,
        });
        assert.isDefined(masterResolved.masterAssistant);
        assert.isUndefined(masterResolved.agentWorkspaces?.governingWorkspace);
      }).pipe(Effect.provide(runtimeLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reads the Agent Workspaces catalog in a single scan per turn resolution", () =>
  Effect.gen(function* () {
    let resolveCatalogCalls = 0;
    let legacyReadCalls = 0;
    const workspaceLayer = Layer.mock(AgentWorkspaceService.AgentWorkspaceService)({
      list: () =>
        Effect.sync(() => {
          legacyReadCalls += 1;
          return { workspaces: [], errors: [] };
        }),
      matchForPath: () =>
        Effect.sync(() => {
          legacyReadCalls += 1;
          return null;
        }),
      readLive: () =>
        Effect.sync(() => {
          legacyReadCalls += 1;
          return {
            workspace: {
              name: "coding" as never,
              description: "Coding",
              path: "/workspaces/coding",
            },
            source: "/workspaces/coding/AGENTS.md",
            instructions: "# Coding",
          };
        }),
      resolveRuntimeCatalog: () =>
        Effect.sync(() => {
          resolveCatalogCalls += 1;
          return {
            workspaces: [
              {
                name: "coding" as never,
                description: "Coding workspace.",
                path: "/workspaces/coding",
              },
            ],
            errors: [],
            governingWorkspace: {
              workspace: {
                name: "coding" as never,
                description: "Coding workspace.",
                path: "/workspaces/coding",
              },
              source: "/workspaces/coding/AGENTS.md",
              instructions: "# Coding\nSingle scan only.",
            },
          };
        }),
    });

    const runtimeLayer = RuntimePolicy.layerFromProjectStore.pipe(
      Layer.provide(workspaceLayer),
      Layer.provide(ServerSettings.layerTest({})),
      Layer.provide(
        Layer.mock(WorkspaceFolders.WorkspaceFolders)({
          forThread: () => Effect.succeed(noWorkspace),
        }),
      ),
      Layer.provide(
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
          listInstances: Effect.succeed([]),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.never,
        }),
      ),
      Layer.provide(
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              title: "Barn Planner",
              workspaceRoot: "/workspaces/coding/barn-planner",
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              hasCustomTitle: false,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: "2026-06-21T00:00:00.000Z",
              updatedAt: "2026-06-21T00:00:00.000Z",
              deletedAt: null,
            }),
        }),
      ),
    );

    yield* Effect.gen(function* () {
      const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
      const resolved = yield* runtimePolicy.resolve({
        thread: makeThread({ now: yield* DateTime.now, worktreePath: null }),
        modelSelection,
      });
      assert.equal(resolveCatalogCalls, 1);
      assert.equal(legacyReadCalls, 0);
      assert.equal(resolved.agentWorkspaces?.governingWorkspace?.name, "coding");
      assert.include(
        resolved.agentWorkspaces?.governingWorkspace?.instructions ?? "",
        "Single scan only.",
      );
    }).pipe(Effect.provide(runtimeLayer));
  }),
);
