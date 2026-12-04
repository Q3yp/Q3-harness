import { CommandId, ProjectId } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  DEFAULT_MASTER_CONSTITUTION,
  MASTER_CONSTITUTION_RELATIVE_PATH,
} from "@t3tools/provider-core/server/runtimeInstructions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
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
import { normalizeWorkspacePathKey, resolveRealPathOrLexical } from "./workspacePathUtils.ts";

const MASTER_DEFAULT_DIR_NAME = "master";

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

const masterFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, MASTER_DEFAULT_DIR_NAME);

export const DEFAULT_MASTER_INIT_GUIDE = `# Master Initialization & Calibration (\`/init\`)

You are running a \`/init\` onboarding or recalibration pass in the Master folder. Never modify anything under \`constitution/\`. Follow Constitution #3 (layer ownership, single source of truth, write only what models get wrong) and #4 (memory taxonomy and index budget) throughout.

## Governing Workspace Principle
A Workspace serves two coupled purposes:
1. **Domain task index**: group tasks of the same class under one clear root so related work stays discoverable.
2. **Instruction isolation**: let that Workspace's top-level \`AGENTS.md\` carry the shared constraints for its task class, preventing rules for unrelated task types from cross-contaminating each other and stopping task-specific rules from piling up in global agent system prompts.

## Phase 1: Read-Only Discovery & Diagnosis
Keep Phase 1 strictly read-only: do not write Master preferences, create/register projects or Workspaces, or edit any global prompt files yet. When discovery streams are independent, dispatch parallel read-only subagents (\`delegate_task\` or native read-only subagents) to gather evidence faster.

Cover five dimensions:
1. **Live T3 & Master state**: inspect existing Master files (\`SOUL.md\`, \`USER.md\`, \`MEMORY.md\`, \`memory/\`, \`workflows/\`) so rerunning \`/init\` refines instead of overwriting; query \`t3_project_list\`, \`workspace_list\`, \`t3_environment_links\` (if available), \`orchestrator_capabilities\`, and \`t3_thread_list\` (\`allProjects: true\`), sampling recent active threads with \`t3_thread_read\`.
2. **Interaction habits**: distill observable working patterns from recent threads and existing memories (autonomy vs confirmation boundaries, review/verification standards, escalation triggers, and communication style/detail level).
3. **Technical & routing preferences**: identify recurring stacks, architectural inclinations, engineering/tooling conventions, and provider/model routing tendencies across task types.
4. **Global agent system-prompt audit**: inspect global instruction files across installed agent harnesses where present (such as \`~/.gemini/AGENTS.md\`, \`~/.gemini/GEMINI.md\`, \`~/.codex/AGENTS.md\`, \`~/.claude/CLAUDE.md\`, and global rules directories). Classify rules into: (a) truly cross-task rules that belong globally, (b) task-type-specific rules that should migrate into a matching Workspace top-level \`AGENTS.md\` to eliminate cross-task contamination, and (c) duplicates or conflicts across harnesses.
5. **Workspace coverage & project assignment**: assess missing or overlapping Workspaces and unassigned projects against the Governing Workspace Principle, and draft a concrete list of recommended Workspaces plus project-to-Workspace assignments.

## Phase 2: Single-Round High-Signal Confirmation
Present one structured, evidence-backed calibration proposal so the user confirms or adjusts in a single round rather than answering an open-ended questionnaire:
- **Live snapshot**: projects, Workspaces, linked environments, providers/models, and recent focus.
- **Drafted profile & preferences**: observed interaction habits and technical/routing preferences for confirmation or correction.
- **Workspace & project assignment proposal**: recommended Workspaces to create/adjust and where each project belongs.
- **Global prompt migration & cleanup plan**: specific rules proposed to stay global, move to a named Workspace's top-level \`AGENTS.md\`, deduplicate, or reconcile across harnesses.
- **Remaining gaps**: ask only what live state cannot answer (at most 3 to 5 concise questions, such as preferred address/language/tone or recurring SOPs for \`workflows/\`).

**Gate**: stop and wait for explicit user confirmation before writing subjective preferences, creating/registering projects or Workspaces, authoring Workspace \`AGENTS.md\`, or modifying any global agent prompt file, unless the user already gave explicit instructions upfront in this \`/init\` message.

## Phase 3: Persist Confirmed Changes & Close Out
Apply only what the user confirmed:
1. **Master memory & workflows**: update \`SOUL.md\`, \`USER.md\`, typed \`memory/*.md\` topic files (following Constitution #4), and agreed \`workflows/*.md\` SOPs, then rebuild \`MEMORY.md\` strictly as a 1-line-per-entry index under 140 lines.
2. **Workspaces & top-level \`AGENTS.md\`**: execute confirmed project/Workspace creation or registration (\`t3_project_*\`, \`create_workspace\`, \`workspace_register\`) and author or refine each Workspace's top-level \`AGENTS.md\` per Constitution #3 (durable domain principles, boundaries, and capability routing only; no single-case anecdotes or restated tool contracts).
3. **Global prompt migrations**: execute approved edits and migrations across global agent instruction files so each rule lives in a single authoritative layer without cross-task leakage.

Finish with a concise summary of updated Master files, registered/updated Workspaces and \`AGENTS.md\`, applied global prompt changes, and any deferred items.
`;

const DEFAULT_MASTER_FILES: ReadonlyArray<{
  readonly relativePath: string;
  readonly content: string;
}> = [
  {
    relativePath: "AGENTS.md",
    content: `# Master Local Notes

Local operating map for this folder (Constitution is injected by the server on every turn; do not restate or contradict it here).

- \`SOUL.md\`: communication tone and style preferences.
- \`USER.md\`: durable user preferences, working patterns, and decision habits.
- \`MEMORY.md\` & \`memory/\`: cross-project memory index and typed topic notes.
- \`workflows/\`: repeatable multi-step orchestration SOPs.
- \`INIT.md\`: onboarding and recalibration guide for \`/init\`.
- \`DREAM.md\`: consolidation guide for \`/dream\`.
`,
  },
  {
    relativePath: MASTER_CONSTITUTION_RELATIVE_PATH,
    content: `${DEFAULT_MASTER_CONSTITUTION}\n`,
  },
  {
    relativePath: "SOUL.md",
    content: `# Soul

- Be direct, calm, observant, and genuinely helpful.
- Match the user's language and level of detail; lead with the answer or action.
- Preserve context across sessions without being verbose or ceremonial.
- Respect boundaries: ask before destructive or irreversible external actions.
`,
  },
  {
    relativePath: "USER.md",
    content: `# User Profile & Preferences

Record durable facts, preferred tools, communication preferences, and recurring workflows here.
`,
  },
  {
    relativePath: "MEMORY.md",
    content: `# Memory

Durable cross-project facts, workspace maps, prompt & agent orchestration lessons, reusable custom agent roles, and links to deeper notes under \`memory/\`.
`,
  },
  {
    relativePath: "workflows/README.md",
    content: `# Master Workflows

Store repeatable multi-step orchestration SOPs here (for example: scout with \`delegate_task\` -> draft brief and launch/continue a project thread -> verify with an independent review agent -> synthesize for the user).

Keep each workflow concise, concrete, and updated from real outcomes.
`,
  },
  {
    relativePath: "INIT.md",
    content: DEFAULT_MASTER_INIT_GUIDE,
  },
  {
    relativePath: "DREAM.md",
    content: `# Dream Consolidation (4-Phase Protocol)

You are running a \`/dream\` consolidation pass in the Master folder. Never modify anything under \`constitution/\`.

## Phase 1: Orient
- If \`<previous_dream_diff>\` is provided in this turn, inspect it first so you build on the previous consolidation pass rather than repeating or undoing it.
- Inspect \`MEMORY.md\`, \`memory/\`, \`USER.md\`, and \`workflows/\` to see what is currently stored.

## Phase 2: Gather Signal
- Review this Master conversation and recent Master-launched or active threads via \`t3_thread_list\` (\`allProjects: true\`) and \`t3_thread_read\`.
- Extract durable signals: user corrections, preferences, recurring decisions, project/workspace changes, prompt-crafting lessons, and reusable custom agent roles. Skip derivable code/git facts and ephemeral debug logs.

## Phase 3: Consolidate
- Store or update durable memories in typed topic files under \`memory/*.md\` with YAML frontmatter (\`name\`, \`description\`, \`type\`: \`user\` | \`feedback\` | \`project\` | \`reference\` | \`agent\`, and \`modified\` ISO timestamp).
- For \`feedback\` and \`project\` notes, record \`Why:\` and \`How to apply:\`. Convert relative dates ("yesterday", "next week") to absolute ISO dates.
- Merge duplicates, resolve contradictions against live state, and refine repeatable multi-step patterns under \`workflows/\`.

## Phase 4: Prune & Index
- Remove dead or obsolete topic files and stale pointers.
- Rebuild \`MEMORY.md\` strictly as a concise 1-line-per-entry index under 140 lines (startup loads only the first 200 lines / 25 KB).
- Do not continue the main thread's active task; finish with a concise summary of files created, updated, or pruned.
`,
  },
];

export class MasterAssistantService extends Context.Service<
  MasterAssistantService,
  {
    readonly masterRoot: Effect.Effect<string>;
    readonly getMasterProjectId: Effect.Effect<Option.Option<ProjectId>>;
    readonly readConstitution: Effect.Effect<
      Option.Option<{ readonly path: string; readonly content: string }>
    >;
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
    for (const file of DEFAULT_MASTER_FILES) {
      const fullPath = path.join(workspaceRoot, file.relativePath);
      const exists = yield* fileSystem.exists(fullPath).pipe(Effect.orElseSucceed(() => false));
      if (exists) continue;
      yield* fileSystem
        .writeFileString(fullPath, file.content)
        .pipe(Effect.mapError((cause) => new MasterAssistantError({ workspaceRoot, cause })));
    }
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

  return MasterAssistantService.of({
    masterRoot,
    getMasterProjectId,
    readConstitution,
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
