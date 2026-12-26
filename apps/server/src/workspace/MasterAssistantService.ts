import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { MASTER_CONSTITUTION_RELATIVE_PATH } from "@t3tools/provider-core/server/runtimeInstructions";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  assembleMasterAgentsMd,
  migrateLegacyAgentsUnlocked,
  withAssemblyLock,
  type AssembleMasterAgentsResult,
} from "./masterAgentsAssembler.ts";
import {
  DEFAULT_MASTER_INIT_GUIDE,
  DEFAULT_MASTER_USER_SEED,
  MANAGED_MASTER_FILES,
  MASTER_AGENTS_AUTO_GENERATED_HEADER,
  MASTER_INTERACTIONS_MIGRATION_VERSION,
  MASTER_MANAGED_TEMPLATES_STATE_FILE,
  MASTER_MANAGED_TEMPLATES_VERSION,
  MUTABLE_MASTER_FILES,
  parseManagedTemplatesVersion,
  serializeManagedTemplatesState,
} from "./masterAssistantTemplates.ts";
import { normalizeWorkspacePathKey, resolveRealPathOrLexical } from "./workspacePathUtils.ts";

export {
  assembleMasterAgentsMd,
  DEFAULT_MASTER_INIT_GUIDE,
  MASTER_AGENTS_AUTO_GENERATED_HEADER,
  MASTER_MANAGED_TEMPLATES_VERSION,
  type AssembleMasterAgentsResult,
};

const MASTER_DEFAULT_DIR_NAME = "master";
const LEGACY_USER_PREFERENCES_HEADING = /^(\uFEFF?\s*)#\s+User Preferences([ \t]*(?:\r?\n|$))/i;

export class MasterAssistantError extends Schema.TaggedError<MasterAssistantError>()(
  "MasterAssistantError",
  {
    workspaceRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const detail =
      this.cause instanceof Error
        ? this.cause.message
        : typeof this.cause === "string"
          ? this.cause
          : "";
    return detail
      ? `Failed to prepare Master assistant folder at ${this.workspaceRoot}: ${detail}`
      : `Failed to prepare Master assistant folder at ${this.workspaceRoot}.`;
  }
}

const isNotFoundCause = (cause: unknown): boolean => {
  if (cause === null || typeof cause !== "object") return false;
  if ("reason" in cause) {
    const reason = (cause as { readonly reason?: { readonly _tag?: string } }).reason;
    if (reason?._tag === "NotFound") return true;
  }
  if ("code" in cause && (cause as NodeJS.ErrnoException).code === "ENOENT") return true;
  return false;
};

const masterFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, MASTER_DEFAULT_DIR_NAME);

export class MasterAssistantService extends Context.Service<
  MasterAssistantService,
  {
    readonly masterRoot: Effect.Effect<string>;
    readonly getMasterProjectId: Effect.Effect<Option.Option<ProjectId>>;
    readonly readConstitution: Effect.Effect<
      Option.Option<{ readonly path: string; readonly content: string }>
    >;
    readonly assembleAgentsMd: Effect.Effect<Option.Option<AssembleMasterAgentsResult>>;
    readonly ensureMasterProject: Effect.Effect<
      { readonly projectId: ProjectId; readonly workspaceRoot: string },
      MasterAssistantError
    >;
    readonly isMasterProject: (projectId: ProjectId) => Effect.Effect<boolean>;
    readonly isMasterPath: (folderPath: string) => Effect.Effect<boolean>;
  }
>()("t3/workspace/MasterAssistantService") {}

const makeWithProjects = Effect.fn("MasterAssistantService.makeWithProjects")(function* (
  projects: ProjectService.ProjectService["Service"] | undefined,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const random = yield* SecureRandom.SecureRandom;
  const projectStore = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectStore.ProjectStoreV2),
  );
  const serverSettings = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  );

  const normalizeKey = (target: string) => normalizeWorkspacePathKey(target, path);

  const resolveConfiguredRoot: Effect.Effect<string> = Effect.gen(function* () {
    const configured =
      serverSettings === undefined
        ? ""
        : yield* serverSettings.getSettings.pipe(
            Effect.map((settings) => settings.masterWorkspaceRoot.trim()),
            Effect.orElseSucceed(() => ""),
          );
    if (configured.length > 0) {
      const expanded = expandHomePath(configured, home);
      if (path.isAbsolute(expanded)) {
        return path.resolve(expanded);
      }
      return path.resolve(config.baseDir, expanded);
    }
    return masterFolderRoot(config.baseDir, path);
  });

  const hasActiveProjectAtRoot = (target: string): Effect.Effect<boolean> => {
    if (projectStore !== undefined) {
      return projectStore.findActiveByWorkspaceRoot(target).pipe(
        Effect.map(Option.isSome),
        Effect.orElseSucceed(() => false),
      );
    }
    if (projects !== undefined) {
      return projects.getByWorkspaceRoot(target).pipe(
        Effect.map(Option.isSome),
        Effect.orElseSucceed(() => false),
      );
    }
    return Effect.succeed(false);
  };

  const canonicalRoot = (root: string) =>
    fileSystem.realPath(root).pipe(
      Effect.flatMap((target) =>
        target === root
          ? Effect.succeed(root)
          : hasActiveProjectAtRoot(target).pipe(Effect.map((exists) => (exists ? target : root))),
      ),
      Effect.orElseSucceed(() => root),
    );

  const masterRoot: MasterAssistantService["Service"]["masterRoot"] = resolveConfiguredRoot.pipe(
    Effect.flatMap(canonicalRoot),
  );

  const readStoredTemplatesVersion = Effect.fn("MasterAssistantService.readStoredTemplatesVersion")(
    function* (workspaceRoot: string) {
      const statePath = path.join(workspaceRoot, MASTER_MANAGED_TEMPLATES_STATE_FILE);
      const rawState = yield* fileSystem.readFileString(statePath).pipe(
        Effect.catchIf(isNotFoundCause, () => Effect.succeed("")),
        Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })),
      );
      return { statePath, storedVersion: parseManagedTemplatesVersion(rawState) };
    },
  );

  const migrateLegacyUserToInteractionsUnlocked = Effect.fn(
    "MasterAssistantService.migrateLegacyUserToInteractionsUnlocked",
  )(
    function* (workspaceRoot: string, storedVersion: number) {
      if (storedVersion >= MASTER_INTERACTIONS_MIGRATION_VERSION) return false;
      const interactionsPath = path.join(workspaceRoot, "INTERACTIONS.md");
      const interactionsExists = yield* fileSystem.exists(interactionsPath);
      if (interactionsExists) return false;

      const userPath = path.join(workspaceRoot, "USER.md");
      const existingUser = yield* fileSystem.readFileString(userPath).pipe(
        Effect.asSome,
        Effect.catchIf(isNotFoundCause, () => Effect.succeedNone),
      );
      if (Option.isNone(existingUser)) return false;

      const rawUser = existingUser.value;
      const hasLegacyHeading = LEGACY_USER_PREFERENCES_HEADING.test(rawUser);
      // Pre-v7 installs have an older template state version and/or the legacy "# User Preferences" heading.
      if (storedVersion === 0 && !hasLegacyHeading) return false;
      if (rawUser.trim().length === 0) return false;

      const migratedInteractions = hasLegacyHeading
        ? rawUser.replace(LEGACY_USER_PREFERENCES_HEADING, "$1# User Interactions$2")
        : rawUser;
      yield* writeFileStringAtomically({
        filePath: interactionsPath,
        contents: migratedInteractions,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      yield* writeFileStringAtomically({
        filePath: userPath,
        contents: DEFAULT_MASTER_USER_SEED,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      return true;
    },
    (effect, workspaceRoot) =>
      Effect.mapError(effect, (cause) => new MasterAssistantError({ workspaceRoot, cause })),
  );

  const syncManagedTemplates = Effect.fn("MasterAssistantService.syncManagedTemplates")(function* (
    workspaceRoot: string,
    state: { readonly statePath: string; readonly storedVersion: number },
  ) {
    const needsUpgrade = state.storedVersion < MASTER_MANAGED_TEMPLATES_VERSION;

    for (const file of MANAGED_MASTER_FILES) {
      const fullPath = path.join(workspaceRoot, file.relativePath);
      const existing = yield* fileSystem.readFileString(fullPath).pipe(
        Effect.asSome,
        Effect.catchIf(isNotFoundCause, () => Effect.succeedNone),
        Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })),
      );
      if (Option.isSome(existing) && (!needsUpgrade || existing.value === file.content)) {
        continue;
      }
      yield* writeFileStringAtomically({
        filePath: fullPath,
        contents: file.content,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })),
      );
    }

    if (needsUpgrade) {
      const now = yield* DateTime.now;
      const nextState = serializeManagedTemplatesState({
        version: MASTER_MANAGED_TEMPLATES_VERSION,
        updatedAt: DateTime.formatIso(now),
      });
      yield* writeFileStringAtomically({
        filePath: state.statePath,
        contents: nextState,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })),
      );
    }
  });

  const scaffoldMissingFiles = Effect.fn("MasterAssistantService.scaffoldMissingFiles")(function* (
    workspaceRoot: string,
  ) {
    yield* fileSystem
      .makeDirectory(workspaceRoot, { recursive: true })
      .pipe(Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })));
    for (const dirName of ["constitution", "memory", "workflows"]) {
      yield* fileSystem
        .makeDirectory(path.join(workspaceRoot, dirName), { recursive: true })
        .pipe(Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })));
    }
    // Migrate legacy hand-written AGENTS.md and pre-v7 USER.md before scaffolding defaults or bumping state.
    yield* withAssemblyLock(
      workspaceRoot,
      path,
      Effect.gen(function* () {
        yield* migrateLegacyAgentsUnlocked(workspaceRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })),
        );
        const templateState = yield* readStoredTemplatesVersion(workspaceRoot);
        yield* migrateLegacyUserToInteractionsUnlocked(workspaceRoot, templateState.storedVersion);
        yield* syncManagedTemplates(workspaceRoot, templateState);
        for (const file of MUTABLE_MASTER_FILES) {
          const fullPath = path.join(workspaceRoot, file.relativePath);
          const exists = yield* fileSystem
            .exists(fullPath)
            .pipe(Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })));
          if (exists) continue;
          yield* writeFileStringAtomically({
            filePath: fullPath,
            contents: file.content,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })),
          );
        }
      }),
    );
    yield* assembleMasterAgentsMd(workspaceRoot).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })),
    );
  });

  const getMasterProjectId: MasterAssistantService["Service"]["getMasterProjectId"] = Effect.gen(
    function* () {
      const root = yield* masterRoot;
      if (projectStore !== undefined) {
        return yield* projectStore.findActiveByWorkspaceRoot(root).pipe(
          Effect.map(Option.map((project) => project.projectId)),
          Effect.orElseSucceed(() => Option.none<ProjectId>()),
        );
      }
      if (projects !== undefined) {
        return yield* projects.getByWorkspaceRoot(root).pipe(
          Effect.map(Option.map((project) => project.id)),
          Effect.orElseSucceed(() => Option.none<ProjectId>()),
        );
      }
      return Option.none<ProjectId>();
    },
  );

  const ensureMasterProject: MasterAssistantService["Service"]["ensureMasterProject"] = Effect.gen(
    function* () {
      const configuredRoot = yield* resolveConfiguredRoot;
      yield* scaffoldMissingFiles(configuredRoot);
      const workspaceRoot = yield* canonicalRoot(configuredRoot);
      if (projects === undefined) {
        return yield* new MasterAssistantError({
          workspaceRoot,
          cause: "ProjectService is unavailable.",
        });
      }
      const id = yield* random
        .uuidV4()
        .pipe(Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })));
      const bootstrapped = yield* projects
        .bootstrap({
          commandId: CommandId.make(`master-project:${id}`),
          projectId: ProjectId.make(id),
          title: "Master",
          workspaceRoot,
        })
        .pipe(
          Effect.catchTags({
            ProjectConflictError: (conflict) =>
              Effect.succeed({
                project: { id: conflict.conflictingProjectId },
                created: false,
              }),
          }),
          Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })),
        );
      if (bootstrapped.created) {
        yield* projects
          .update({
            commandId: CommandId.make(`master-project-icon:${id}`),
            projectId: bootstrapped.project.id,
            projectIcon: { kind: "lucide", name: "bot", color: "violet" },
          })
          .pipe(Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })));
      }
      return { projectId: bootstrapped.project.id, workspaceRoot };
    },
  );

  const isMasterPath: MasterAssistantService["Service"]["isMasterPath"] = Effect.fn(
    "MasterAssistantService.isMasterPath",
  )(function* (folderPath) {
    const root = yield* masterRoot;
    if (normalizeKey(folderPath) === normalizeKey(root)) return true;
    const realCandidate = yield* resolveRealPathOrLexical(fileSystem, path, folderPath);
    const realRoot = yield* resolveRealPathOrLexical(fileSystem, path, root);
    return normalizeKey(realCandidate) === normalizeKey(realRoot);
  });

  const isMasterProject: MasterAssistantService["Service"]["isMasterProject"] = Effect.fn(
    "MasterAssistantService.isMasterProject",
  )(function* (projectId) {
    const workspaceRoot =
      projectStore !== undefined
        ? yield* projectStore.get(projectId).pipe(
            Effect.map(Option.map((project) => project.workspaceRoot)),
            Effect.orElseSucceed(() => Option.none<string>()),
          )
        : projects !== undefined
          ? yield* projects.getById(projectId).pipe(
              Effect.map(Option.map((project) => project.workspaceRoot)),
              Effect.orElseSucceed(() => Option.none<string>()),
            )
          : Option.none<string>();
    return Option.isSome(workspaceRoot) ? yield* isMasterPath(workspaceRoot.value) : false;
  });

  const readConstitution: MasterAssistantService["Service"]["readConstitution"] = Effect.gen(
    function* () {
      const root = yield* masterRoot;
      const constitutionPath = path.join(root, MASTER_CONSTITUTION_RELATIVE_PATH);
      return yield* fileSystem.readFileString(constitutionPath).pipe(
        Effect.map((content) =>
          content.trim().length > 0
            ? Option.some({ path: constitutionPath, content })
            : Option.none<{ readonly path: string; readonly content: string }>(),
        ),
        Effect.orElseSucceed(() =>
          Option.none<{ readonly path: string; readonly content: string }>(),
        ),
      );
    },
  );

  const assembleAgentsMd: MasterAssistantService["Service"]["assembleAgentsMd"] = Effect.gen(
    function* () {
      const root = yield* masterRoot;
      return yield* assembleMasterAgentsMd(root).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.asSome,
        Effect.catch((cause) =>
          Effect.logWarning("Failed to assemble Master AGENTS.md", {
            masterRoot: root,
            cause,
          }).pipe(Effect.as(Option.none<AssembleMasterAgentsResult>())),
        ),
      );
    },
  );

  return MasterAssistantService.of({
    masterRoot,
    getMasterProjectId,
    readConstitution,
    assembleAgentsMd,
    ensureMasterProject,
    isMasterProject,
    isMasterPath,
  });
});

/** Full layer with ProjectService required so `ensureMasterProject` is always wired. */
export const layer = Layer.effect(
  MasterAssistantService,
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    return yield* makeWithProjects(projects);
  }),
);

/**
 * Separate layer instance for read-only consumers (KnownWorkspaces, RuntimePolicy) that only check
 * `masterRoot` / `isMasterPath` without pulling in `ProjectService` or colliding in Layer's MemoMap.
 */
export const layerReadOnly = Layer.effect(
  MasterAssistantService,
  Effect.suspend(() => makeWithProjects(undefined)),
);
