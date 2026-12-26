import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { Project } from "@t3tools/contracts/project";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as MasterAssistantService from "./MasterAssistantService.ts";

function makeTestLayer(input: {
  readonly baseDir: string;
  readonly configuredMasterRoot?: string;
}) {
  const projectsById = new Map<ProjectId, Project>();
  const projectServiceLayer = Layer.mock(ProjectService.ProjectService)({
    bootstrap: (payload) =>
      Effect.sync(() => {
        const existing = [...projectsById.values()].find(
          (project) => project.workspaceRoot.toLowerCase() === payload.workspaceRoot.toLowerCase(),
        );
        if (existing) {
          return { project: existing, created: false };
        }
        const now = DateTime.formatIso(DateTime.makeUnsafe(0));
        const created: Project = {
          id: payload.projectId,
          title: payload.title,
          workspaceRoot: payload.workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        };
        projectsById.set(created.id, created);
        return { project: created, created: true };
      }),
    update: (payload) =>
      Effect.sync(() => {
        const existing = projectsById.get(payload.projectId)!;
        const updated: Project = {
          ...existing,
          ...(payload.projectIcon === undefined ? {} : { projectIcon: payload.projectIcon }),
        };
        projectsById.set(updated.id, updated);
        return updated;
      }),
    getById: (id) => Effect.succeed(Option.fromUndefinedOr(projectsById.get(id))),
    getByWorkspaceRoot: (workspaceRoot) =>
      Effect.succeed(
        Option.fromUndefinedOr(
          [...projectsById.values()].find(
            (project) => project.workspaceRoot.toLowerCase() === workspaceRoot.toLowerCase(),
          ),
        ),
      ),
  });

  const serverSettingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings: Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      masterWorkspaceRoot: input.configuredMasterRoot ?? "",
    }),
  });

  const configLayer = ServerConfig.layerTest(input.baseDir, input.baseDir);
  return MasterAssistantService.layer.pipe(
    Layer.provideMerge(projectServiceLayer),
    Layer.provideMerge(serverSettingsLayer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );
}

it.effect("scaffolds master assistant files once without overwriting user edits", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const layer = makeTestLayer({ baseDir });

    yield* Effect.gen(function* () {
      const master = yield* MasterAssistantService.MasterAssistantService;
      const first = yield* master.ensureMasterProject;
      assert.equal(
        path.resolve(first.workspaceRoot).toLowerCase(),
        path.resolve(baseDir, "master").toLowerCase(),
      );
      assert.isTrue(yield* master.isMasterProject(first.projectId));
      assert.isTrue(yield* master.isMasterPath(first.workspaceRoot));

      for (const file of [
        "AGENTS.md",
        "AGENT.md",
        "SOUL.md",
        "USER.md",
        "INTERACTIONS.md",
        "MEMORY.md",
        "INIT.md",
        "DREAM.md",
        "constitution/CONSTITUTION.md",
        "workflows/README.md",
      ]) {
        assert.isTrue(yield* fs.exists(path.join(first.workspaceRoot, file)));
      }
      assert.equal(yield* fs.readFileString(path.join(first.workspaceRoot, "USER.md")), "# User\n");
      assert.include(
        yield* fs.readFileString(path.join(first.workspaceRoot, "INTERACTIONS.md")),
        "# User Interactions",
      );
      const assembled = yield* fs.readFileString(path.join(first.workspaceRoot, "AGENTS.md"));
      assert.include(assembled, MasterAssistantService.MASTER_AGENTS_AUTO_GENERATED_HEADER);
      const soulIdx = assembled.indexOf("# Soul");
      const agentIdx = assembled.indexOf("# Behavior Principles");
      const userIdx = assembled.indexOf("# User\n");
      const interactionsIdx = assembled.indexOf("# User Interactions");
      const memoryIdx = assembled.indexOf("# Memory");
      assert.isTrue(
        soulIdx >= 0 &&
          soulIdx < agentIdx &&
          agentIdx < userIdx &&
          userIdx < interactionsIdx &&
          interactionsIdx < memoryIdx,
      );
      assert.include(
        yield* fs.readFileString(path.join(first.workspaceRoot, "INIT.md")),
        "Governing Workspace Principle",
      );
      assert.isTrue(yield* fs.exists(path.join(first.workspaceRoot, "constitution")));
      assert.isTrue(yield* fs.exists(path.join(first.workspaceRoot, "memory")));
      assert.isTrue(yield* fs.exists(path.join(first.workspaceRoot, "workflows")));
      assert.deepStrictEqual(yield* master.getMasterProjectId, Option.some(first.projectId));

      // Within the same template version, user edits to both mutable and managed files are preserved.
      const soulPath = path.join(first.workspaceRoot, "SOUL.md");
      yield* fs.writeFileString(soulPath, "# Custom Soul\nKeep it concise.\n");
      const constitutionPath = path.join(first.workspaceRoot, "constitution", "CONSTITUTION.md");
      yield* fs.writeFileString(constitutionPath, "# User Constitution\nAlways delegate.\n");
      const dreamPath = path.join(first.workspaceRoot, "DREAM.md");
      yield* fs.writeFileString(dreamPath, "# Custom Dream\n");

      const second = yield* master.ensureMasterProject;
      assert.equal(second.projectId, first.projectId);
      assert.equal(yield* fs.readFileString(soulPath), "# Custom Soul\nKeep it concise.\n");
      assert.equal(
        yield* fs.readFileString(constitutionPath),
        "# User Constitution\nAlways delegate.\n",
      );
      assert.equal(yield* fs.readFileString(dreamPath), "# Custom Dream\n");
      assert.include(
        yield* fs.readFileString(path.join(first.workspaceRoot, "AGENTS.md")),
        "# Custom Soul\nKeep it concise.",
      );
      const idempotent = yield* MasterAssistantService.assembleMasterAgentsMd(first.workspaceRoot);
      assert.isFalse(idempotent.written);

      // When a template version upgrade occurs, managed files overwrite directly without creating
      // .previous.md backups, and mutable or unrelated user files remain untouched.
      const statePath = path.join(first.workspaceRoot, ".master-templates-state.json");
      const stateAfterFirst = JSON.parse(yield* fs.readFileString(statePath)) as {
        readonly version: number;
      };
      assert.equal(
        stateAfterFirst.version,
        MasterAssistantService.MASTER_MANAGED_TEMPLATES_VERSION,
      );
      const unrelatedUserBackup = path.join(first.workspaceRoot, "notes.previous.md");
      yield* fs.writeFileString(unrelatedUserBackup, "user file must survive");
      yield* fs.writeFileString(
        statePath,
        JSON.stringify({ version: 4, updatedAt: "2026-01-01T00:00:00Z" }),
      );

      yield* master.ensureMasterProject;
      assert.equal(yield* fs.readFileString(soulPath), "# Custom Soul\nKeep it concise.\n");
      assert.isFalse(
        yield* fs.exists(
          path.join(first.workspaceRoot, "constitution", "CONSTITUTION.previous.md"),
        ),
      );
      assert.isFalse(yield* fs.exists(path.join(first.workspaceRoot, "DREAM.previous.md")));
      assert.isFalse(yield* fs.exists(path.join(first.workspaceRoot, "INIT.previous.md")));
      assert.equal(yield* fs.readFileString(unrelatedUserBackup), "user file must survive");
      const readConstitution = yield* master.readConstitution;
      assert.isTrue(Option.isSome(readConstitution));
      if (Option.isSome(readConstitution)) {
        assert.include(readConstitution.value.content, "# Master Constitution");
        assert.include(readConstitution.value.content, "## 7. What and How to Update");
        assert.include(readConstitution.value.content, "`USER.md` (understanding the user)");
        assert.include(
          readConstitution.value.content,
          "`INTERACTIONS.md` (user interactions and operating defaults)",
        );
        assert.include(readConstitution.value.content, "always-on distilled memory");
      }
      const upgradedDream = yield* fs.readFileString(dreamPath);
      assert.include(upgradedDream, "## 1. Realign and cleanse first");
      assert.include(upgradedDream, "INTERACTIONS.md");
      assert.include(upgradedDream, "## 3. Distill MEMORY.md and close");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "migrates pre-v7 USER.md into INTERACTIONS.md without data loss and does not misclassify post-upgrade folders",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped();

      // 1. Existing v6 install with legacy "# User Preferences" USER.md and no INTERACTIONS.md.
      const v6Dir = path.join(baseDir, "v6-master");
      yield* fs.makeDirectory(v6Dir, { recursive: true });
      yield* fs.writeFileString(
        path.join(v6Dir, ".master-templates-state.json"),
        JSON.stringify({ version: 6, updatedAt: "2026-12-01T00:00:00Z" }),
      );
      yield* fs.writeFileString(
        path.join(v6Dir, "USER.md"),
        "# User Preferences\n\n- Reply in Chinese.\n- Always run independent review before push.\n",
      );

      yield* Effect.gen(function* () {
        const master = yield* MasterAssistantService.MasterAssistantService;
        yield* master.ensureMasterProject;

        const interactions = yield* fs.readFileString(path.join(v6Dir, "INTERACTIONS.md"));
        assert.equal(
          interactions,
          "# User Interactions\n\n- Reply in Chinese.\n- Always run independent review before push.\n",
        );
        assert.equal(yield* fs.readFileString(path.join(v6Dir, "USER.md")), "# User\n");
        const assembled = yield* fs.readFileString(path.join(v6Dir, "AGENTS.md"));
        assert.include(assembled, "Reply in Chinese.");
        assert.include(assembled, "Always run independent review before push.");

        // Re-running ensureMasterProject is idempotent and preserves edits to USER.md.
        yield* fs.writeFileString(
          path.join(v6Dir, "USER.md"),
          "# User\n\n- Builds local-first agent tools.\n",
        );
        yield* master.ensureMasterProject;
        assert.equal(
          yield* fs.readFileString(path.join(v6Dir, "USER.md")),
          "# User\n\n- Builds local-first agent tools.\n",
        );
        assert.equal(
          yield* fs.readFileString(path.join(v6Dir, "INTERACTIONS.md")),
          "# User Interactions\n\n- Reply in Chinese.\n- Always run independent review before push.\n",
        );
      }).pipe(Effect.provide(makeTestLayer({ baseDir, configuredMasterRoot: v6Dir })));

      // 2. Pre-state-file folder whose USER.md already holds a post-upgrade "# User" portrait.
      const postUpgradeDir = path.join(baseDir, "post-upgrade-master");
      yield* fs.makeDirectory(postUpgradeDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(postUpgradeDir, "USER.md"),
        "# User\n\n- Prefers concise architectural tradeoffs.\n",
      );
      yield* Effect.gen(function* () {
        const master = yield* MasterAssistantService.MasterAssistantService;
        yield* master.ensureMasterProject;

        assert.equal(
          yield* fs.readFileString(path.join(postUpgradeDir, "USER.md")),
          "# User\n\n- Prefers concise architectural tradeoffs.\n",
        );
        assert.include(
          yield* fs.readFileString(path.join(postUpgradeDir, "INTERACTIONS.md")),
          "# User Interactions",
        );
      }).pipe(Effect.provide(makeTestLayer({ baseDir, configuredMasterRoot: postUpgradeDir })));

      // 3. Pre-state-file folder with legacy "# User Preferences" heading still migrates.
      const preStateDir = path.join(baseDir, "pre-state-master");
      yield* fs.makeDirectory(preStateDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(preStateDir, "USER.md"),
        "# User Preferences\n\n- Keep PRs small.\n",
      );
      yield* Effect.gen(function* () {
        const master = yield* MasterAssistantService.MasterAssistantService;
        yield* master.ensureMasterProject;

        assert.equal(
          yield* fs.readFileString(path.join(preStateDir, "INTERACTIONS.md")),
          "# User Interactions\n\n- Keep PRs small.\n",
        );
        assert.equal(yield* fs.readFileString(path.join(preStateDir, "USER.md")), "# User\n");
      }).pipe(Effect.provide(makeTestLayer({ baseDir, configuredMasterRoot: preStateDir })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("honors custom masterWorkspaceRoot from server settings", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const customDir = path.join(baseDir, "custom-assistant");
    const layer = makeTestLayer({ baseDir, configuredMasterRoot: customDir });

    yield* Effect.gen(function* () {
      const master = yield* MasterAssistantService.MasterAssistantService;
      const resolvedRoot = yield* master.masterRoot;
      assert.equal(path.resolve(resolvedRoot).toLowerCase(), path.resolve(customDir).toLowerCase());

      const ensured = yield* master.ensureMasterProject;
      assert.isTrue(yield* fs.exists(path.join(ensured.workspaceRoot, "MEMORY.md")));
      assert.isTrue(yield* master.isMasterProject(ensured.projectId));
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("building layerReadOnly first does not poison layer's ProjectService via MemoMap", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const shared = Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), NodeCrypto.layer).pipe(
      Layer.provideMerge(NodeServices.layer),
    );
    const readOnlyConsumer = Layer.effectDiscard(
      MasterAssistantService.MasterAssistantService.pipe(
        Effect.flatMap((master) => master.masterRoot),
      ),
    ).pipe(Layer.provide(MasterAssistantService.layerReadOnly));
    const fullLayer = makeTestLayer({ baseDir });
    const combined = Layer.merge(readOnlyConsumer.pipe(Layer.provide(shared)), fullLayer);

    yield* Effect.gen(function* () {
      const master = yield* MasterAssistantService.MasterAssistantService;
      const ensured = yield* master.ensureMasterProject;
      assert.isTrue(yield* master.isMasterProject(ensured.projectId));
    }).pipe(Effect.provide(combined));
  }).pipe(Effect.provide(NodeServices.layer)),
);
