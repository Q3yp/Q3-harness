// oxlint-disable effecttsgo/node-builtin-import -- Tests run the native status fixture on a loopback HTTP server and sqlite step logs.
import * as NodeHttp from "node:http";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAcpAdapter, type AcpAdapterFlavor } from "@t3tools/provider-acp/server/adapter";
import {
  acpRequestError,
  acpTransportError,
  defaultAcpInitializeResult,
  makeFakeAcpRuntime,
  type FakeAcpRuntimeController,
  type FakeAcpRuntimeOptions,
} from "@t3tools/provider-acp/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  previewRecordingIdFromToolItem,
  sentMessageFromToolItem,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import { ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE } from "../../provider/antigravityAuthSupport.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderEventIngestor from "../ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import { makeTurnInput } from "./AcpAdapter.testkit.ts";
import {
  type AntigravityAdapterOptions,
  type AntigravityAdapterRuntimeInput,
  makeAntigravityAcpAdapterFlavor,
  makeAntigravityAdapter,
} from "./AntigravityAdapter.ts";

const layerSession = AdapterHarness.testLayer();
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const SESSION_ID = "mock-session-1";
const END_TURN = { stopReason: "end_turn" as const };
const AGY_USAGE = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
const AGY_MODELS = [
  { modelId: "gemini-test-low", name: "Gemini Test Low" },
  { modelId: "gemini-test-high", name: "Gemini Test High" },
] as const;

const agyConfigOptions = (): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-test-low",
    options: AGY_MODELS.map((m) => ({ value: m.modelId, name: m.name })),
  },
];

const agyModes = () => ({
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default" },
    { id: "auto_edit", name: "Auto edit" },
    { id: "yolo", name: "YOLO" },
  ],
});

const agyModels = () => ({ currentModelId: "gemini-test-low", availableModels: [...AGY_MODELS] });

const agyInit = (version = "1.5.11", overrides: Partial<EffectAcpSchema.InitializeResponse> = {}) =>
  defaultAcpInitializeResult({
    agentInfo: { name: "Antigravity ACP Server", version },
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { resume: {} },
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
    },
    ...overrides,
  });

const agyStartResult = (
  id = SESSION_ID,
  opts?: { readonly omitConfig?: boolean; readonly version?: string },
): AcpSessionRuntime.AcpSessionRuntimeStartResult => ({
  sessionId: id,
  initializeResult: agyInit(opts?.version),
  sessionSetupResult: {
    sessionId: id,
    modes: agyModes(),
    models: agyModels(),
    ...(opts?.omitConfig ? {} : { configOptions: agyConfigOptions() }),
  },
  modelConfigId: opts?.omitConfig ? undefined : "model",
});

const u = {
  msg: (text: string): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  }),
  thought: (text: string): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text },
  }),
  tc: (
    toolCallId: string,
    title: string,
    kind: EffectAcpSchema.ToolKind,
    status: EffectAcpSchema.ToolCallStatus,
    rawInput?: Record<string, unknown>,
    rawOutput?: unknown,
  ) =>
    ({
      sessionUpdate: "tool_call",
      toolCallId,
      title,
      kind,
      status,
      ...(rawInput === undefined ? {} : { rawInput }),
      ...(rawOutput === undefined ? {} : { rawOutput }),
    }) as EffectAcpSchema.SessionUpdate,
  tcu: (
    toolCallId: string,
    status: EffectAcpSchema.ToolCallStatus,
    extra: Record<string, unknown> = {},
  ) =>
    ({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status,
      ...extra,
    }) as EffectAcpSchema.SessionUpdate,
  cmdDone: (cmd: Record<string, unknown>, output = "Command exited with code 0.", exitCode = 0) =>
    ({
      sessionUpdate: "tool_call_update",
      ...cmd,
      status: "completed",
      rawOutput: { output, exit_code: exitCode },
    }) as EffectAcpSchema.SessionUpdate,
};

const tStep = (
  step_index: number,
  type: string,
  content?: string,
  extra: Record<string, unknown> = {},
) => ({
  step_index,
  type,
  status: "DONE",
  ...(content === undefined ? {} : { content }),
  ...extra,
});

const makeAgyProfile = Effect.fn("makeAgyProfile")(function* (prefix = "t3-agy-") {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix });
  const conversationsDir = path.join(dir, "antigravity-acp", "conversations");
  yield* fileSystem.makeDirectory(conversationsDir, { recursive: true });
  const dbPath = path.join(conversationsDir, `${SESSION_ID}.db`);
  const brainDir = (convId: string, kind: string) =>
    path.join(dir, "antigravity-acp", "brain", convId, ".system_generated", kind);

  const writeFile = (convId: string, kind: string, name: string, body: string) =>
    fileSystem
      .makeDirectory(brainDir(convId, kind), { recursive: true })
      .pipe(
        Effect.andThen(fileSystem.writeFileString(path.join(brainDir(convId, kind), name), body)),
        Effect.orDie,
      );
  const writeJson = (convId: string, kind: string, name: string, value: unknown) =>
    writeFile(convId, kind, name, encodeJson(value));
  const writeTranscript = (convId: string, lines: ReadonlyArray<unknown>) =>
    writeFile(
      convId,
      "logs",
      "transcript.jsonl",
      `${lines.map((l) => encodeJson(l)).join("\n")}\n`,
    );
  const writeMembers = (workerId: string, wakeMode: "working" | "mentions", name = "author") =>
    writeJson(SESSION_ID, "swarm", "members.json", {
      title: "Swarm test",
      members: {
        coordinator: { conversation_id: SESSION_ID, role: "coordinator", wake_mode: "mentions" },
        [name]: {
          conversation_id: workerId,
          role: "worker",
          desired_state: "RUNNING",
          phase: "RUNNING",
          wake_mode: wakeMode,
        },
      },
    });
  const seedSubagent = (
    id: string,
    opts?: { readonly role?: string; readonly toolCallId?: string; readonly content?: string },
  ) =>
    writeJson(
      SESSION_ID,
      "subagents",
      `${id}.json`,
      opts?.role ? { conversationId: id, subagentDescriptor: { role: opts.role } } : {},
    ).pipe(
      Effect.andThen(
        writeJson(id, "messages", "launch.json", {
          sender: SESSION_ID,
          ...(opts?.content ? { content: opts.content } : {}),
          sourceMetadata: {
            tool: {
              toolCall: { id: opts?.toolCallId ?? "call_research", name: "invoke_subagent" },
            },
          },
        }),
      ),
    );
  const seedSwarmWorker = (
    workerId: string,
    brief: string,
    wakeMode: "working" | "mentions",
    steps: ReadonlyArray<unknown>,
  ) =>
    Effect.all([
      writeJson(SESSION_ID, "subagents", `${workerId}.json`, {
        conversationId: workerId,
        subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
        state: "SUBAGENT_STATE_ALIVE",
      }),
      writeJson(workerId, "messages", "launch.json", {
        sender: SESSION_ID,
        content: brief,
        sourceMetadata: {
          tool: {
            conversationId: SESSION_ID,
            toolCall: {
              id: "call_swarm_author",
              name: "swarm",
              argumentsJson: encodeJson({ action: "add", name: "author", brief }),
            },
          },
        },
      }),
      writeTranscript(workerId, steps),
      writeMembers(workerId, wakeMode),
    ]).pipe(Effect.asVoid);

  const appendStep = (type: number, status: number, payload: string) =>
    Effect.sync(() => {
      const db = new NodeSqlite.DatabaseSync(dbPath);
      try {
        db.exec(
          "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
        );
        db.prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)").run(
          type,
          status,
          Buffer.from(payload),
        );
      } finally {
        db.close();
      }
    });
  const writePlannerStep = (
    index: number,
    options?: { readonly status?: number; readonly withToolCall?: boolean },
  ) =>
    Effect.sync(() => {
      const varint = (v: number) => {
        const bytes: number[] = [];
        let rem = v;
        do {
          let b = rem & 0x7f;
          rem >>>= 7;
          if (rem > 0) b |= 0x80;
          bytes.push(b);
        } while (rem > 0);
        return Buffer.from(bytes);
      };
      const field = (n: number, body: Uint8Array) =>
        Buffer.concat([varint((n << 3) | 2), varint(body.length), body]);
      const body = options?.withToolCall
        ? Buffer.concat([
            field(1, Buffer.from("Running tool.")),
            field(7, field(1, Buffer.from("call_1"))),
          ])
        : field(1, Buffer.from("Recovered reply."));
      const db = new NodeSqlite.DatabaseSync(dbPath);
      try {
        db.exec(
          "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
        );
        db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)").run(
          index,
          15,
          options?.status ?? 3,
          0,
          field(20, body),
        );
      } finally {
        db.close();
      }
    });
  return {
    dir,
    dbPath,
    brainDir,
    writeFile,
    writeJson,
    writeTranscript,
    writeMembers,
    seedSubagent,
    seedSwarmWorker,
    appendStep,
    writePlannerStep,
  };
});

describe("AntigravityAdapterV2 Master attachments restart", () => {
  it("requires runtime restart when attached Master workflows are replaced or detached to empty", () => {
    const flavor = makeAntigravityAcpAdapterFlavor({
      instanceId: ProviderInstanceId.make("antigravity-master-attachments-test"),
      random: undefined as never,
      fileSystem: undefined as never,
      path: undefined as never,
      host: undefined as never,
      selfInvocation: undefined as never,
      makeRuntime: () => Effect.die("unused"),
      withProcess: (_stop, task) => task,
      defaultModel: Effect.undefined,
    });
    const withSystemPromptAppend: EffectAcpSchema.InitializeResponse = {
      protocolVersion: 1,
      agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
    };
    const withoutSystemPromptAppend: EffectAcpSchema.InitializeResponse = {
      protocolVersion: 1,
      agentCapabilities: {},
    };
    const basePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const policyWithWorkflow = (slug: string) =>
      ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
        masterAttachments: {
          workflows: [
            {
              slug,
              name: slug,
              description: "Workflow",
              relativePath: `workflows/${slug}.md`,
              body: `Follow ${slug}.`,
            },
          ],
          subagents: [],
          subagentProfile: null,
        },
      });

    const workflowA = policyWithWorkflow("workflow-a");
    const workflowB = policyWithWorkflow("workflow-b");

    // Same attachments: no restart needed, session carries them.
    assert.isFalse(
      flavor.requiresRuntimeRestartForPolicyChange?.(
        withSystemPromptAppend,
        process.cwd(),
        workflowA,
        workflowA,
      ),
    );
    assert.isTrue(
      flavor.sessionCarriesMasterAttachments?.(withSystemPromptAppend, workflowA, workflowA),
    );

    // Replacing workflow requires restart so stale systemPromptAppend is dropped.
    assert.isTrue(
      flavor.requiresRuntimeRestartForPolicyChange?.(
        withSystemPromptAppend,
        process.cwd(),
        workflowA,
        workflowB,
      ),
    );
    assert.isFalse(
      flavor.sessionCarriesMasterAttachments?.(withSystemPromptAppend, workflowA, workflowB),
    );

    // Detaching all workflows back to empty MUST require restart and NOT claim session carries empty.
    assert.isTrue(
      flavor.requiresRuntimeRestartForPolicyChange?.(
        withSystemPromptAppend,
        process.cwd(),
        workflowA,
        basePolicy,
      ),
    );
    assert.isFalse(
      flavor.sessionCarriesMasterAttachments?.(withSystemPromptAppend, workflowA, basePolicy),
    );

    // Attaching a workflow from empty also requires restart when systemPromptAppend is used.
    assert.isTrue(
      flavor.requiresRuntimeRestartForPolicyChange?.(
        withSystemPromptAppend,
        process.cwd(),
        basePolicy,
        workflowA,
      ),
    );

    // When session does not support systemPromptAppend, restart is not triggered.
    assert.isFalse(
      flavor.requiresRuntimeRestartForPolicyChange?.(
        withoutSystemPromptAppend,
        process.cwd(),
        workflowA,
        basePolicy,
      ),
    );
  });

  it.effect(
    "syncs updated Master AGENTS.md to live Antigravity Master sessions without restart or redundant injection",
    () =>
      Effect.gen(function* () {
        const masterPath = process.cwd();
        const makePolicy = (agentsInstructions?: string) =>
          ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: masterPath,
            masterAssistant: {
              path: masterPath,
              constitutionPath: `${masterPath}/constitution/CONSTITUTION.md`,
              constitution: "# Master Constitution",
              agentsPath: `${masterPath}/AGENTS.md`,
              ...(agentsInstructions === undefined ? {} : { agentsInstructions }),
            },
          });
        const prompts: Array<string> = [];
        const agy = yield* openAgyHarness({
          cwd: masterPath,
          runtimePolicy: makePolicy("Rule V1"),
          runtime: {
            initializeResult: {
              protocolVersion: 1,
              agentInfo: { name: "agy", version: "1.5.12" },
              agentCapabilities: {
                _meta: { antigravity: { systemPrompt: { append: true } } },
                sessionCapabilities: { resume: {} },
              },
            },
            onPrompt: (request) =>
              Effect.sync(() => {
                prompts.push(JSON.stringify(request.prompt));
                return { stopReason: "end_turn" as const };
              }),
          },
        });

        // Turn 1 & Turn 2 at V1: native AGENTS.md carries V1, so prompt omits <master_agents_instructions>.
        yield* agy.thread.turn("Turn 1", { runtimePolicy: makePolicy("Rule V1") });
        yield* agy.thread.turn("Turn 2", { runtimePolicy: makePolicy("Rule V1") });
        assert.notInclude(prompts[0]!, "<master_agents_instructions");
        assert.notInclude(prompts[1]!, "<master_agents_instructions");
        assert.equal(agy.spawnCount(), 1);

        // Turn 3 after update to V2: delivers updated <master_agents_instructions> without restarting agy.
        yield* agy.thread.turn("Turn 3", { runtimePolicy: makePolicy("Rule V2") });
        assert.include(prompts[2]!, "<master_agents_instructions");
        assert.include(prompts[2]!, "Rule V2");
        assert.equal(agy.spawnCount(), 1);

        // Turn 4 unchanged at V2: does not repeat <master_agents_instructions>.
        yield* agy.thread.turn("Turn 4", { runtimePolicy: makePolicy("Rule V2") });
        assert.notInclude(prompts[3]!, "<master_agents_instructions");

        // Turn 5 reverted back to V1: re-delivers V1 to supersede V2 in conversation history.
        yield* agy.thread.turn("Turn 5", { runtimePolicy: makePolicy("Rule V1") });
        assert.include(prompts[4]!, "<master_agents_instructions");
        assert.include(prompts[4]!, "Rule V1");

        // Turn 6 cleared to empty: delivers cleared notice once.
        yield* agy.thread.turn("Turn 6", { runtimePolicy: makePolicy(undefined) });
        assert.include(prompts[5]!, "<master_agents_instructions");
        assert.include(prompts[5]!, "is now empty");

        // Turn 7 still empty: no redundant re-injection.
        yield* agy.thread.turn("Turn 7", { runtimePolicy: makePolicy(undefined) });
        assert.notInclude(prompts[6]!, "<master_agents_instructions");
        assert.equal(agy.spawnCount(), 1);
      }).pipe(Effect.provide(layerSession)),
  );
});

interface OpenAgyOptions {
  readonly instanceId?: ProviderInstanceId;
  readonly threadId?: ThreadId;
  readonly cwd?: string;
  readonly profileDirectory?: string;
  readonly agentVersion?: string;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: "default" | "plan";
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
  readonly modelSelection?: ModelSelection;
  readonly initialNativeThreadId?: string;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly onSessionEvent?: AntigravityAdapterOptions["onSessionEvent"];
  readonly flavorOverrides?: Partial<AcpAdapterFlavor>;
  readonly enableContinuation?: boolean;
  readonly ensureThread?: boolean;
  readonly runtime?:
    | FakeAcpRuntimeOptions
    | ((index: number, input: AntigravityAdapterRuntimeInput) => FakeAcpRuntimeOptions);
}

const openAgyHarness = Effect.fn("openAgyHarness")(function* (options: OpenAgyOptions = {}) {
  const instanceId = options.instanceId ?? ProviderInstanceId.make("antigravity-test");
  const threadId = options.threadId ?? ThreadId.make("thread-antigravity-test");
  const selfInvocation = yield* resolveSelfInvocation();
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const offered = yield* Queue.unbounded<void>();
  const scheduledFinalizes = yield* Queue.unbounded<Duration.Input>();
  const promptSettledWithBackgroundWork = yield* Queue.unbounded<void>();
  const promptCallbacks = yield* Queue.unbounded<void>();
  const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
  const detachedCommandHoldChecks = yield* Queue.unbounded<"extended" | "released">();
  const parkedPollerAsleep = yield* Latch.make(false);
  const controllers: Array<FakeAcpRuntimeController> = [];
  let spawnCount = 0;

  const adapterOptions: AntigravityAdapterOptions = {
    instanceId,
    selfInvocation,
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    models: Effect.succeed([
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "thought_level",
              label: "Thinking",
              type: "select",
              role: "reasoning",
              options: [{ id: "high", label: "High" }],
            },
          ],
        },
      },
    ]),
    ...(options.profileDirectory ? { profileDirectory: options.profileDirectory } : {}),
    ...(options.supportsNativeGoals ? { supportsNativeGoals: options.supportsNativeGoals } : {}),
    ...(options.onSessionEvent ? { onSessionEvent: options.onSessionEvent } : {}),
    ...(options.enableContinuation === false
      ? {}
      : {
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => void offers.push(request)).pipe(
                Effect.andThen(Queue.offer(offered, undefined)),
                Effect.asVoid,
              ),
          },
        }),
    makeRuntime: (runtimeInput) =>
      Effect.gen(function* () {
        const index = spawnCount++;
        const overrides =
          typeof options.runtime === "function"
            ? options.runtime(index, runtimeInput)
            : (options.runtime ?? {});
        const fake = yield* makeFakeAcpRuntime({
          sessionId: SESSION_ID,
          initializeResult: agyInit(options.agentVersion),
          configOptions: agyConfigOptions(),
          modes: agyModes(),
          models: agyModels(),
          onPrompt: () => Effect.succeed(END_TURN),
          ...overrides,
        });
        controllers.push(fake.controller);
        yield* Effect.addFinalizer(() => fake.controller.close());
        return fake.attach(runtimeInput);
      }),
  };

  const needsCustomFlavor =
    options.flavorOverrides !== undefined || options.enableContinuation !== false;
  const adapter = needsCustomFlavor
    ? yield* makeAcpAdapter({
        instanceId,
        selfInvocation,
        flavor: {
          ...makeAntigravityAcpAdapterFlavor({
            ...adapterOptions,
            random: yield* SecureRandom.SecureRandom,
            fileSystem: yield* FileSystem.FileSystem,
            path: yield* Path.Path,
            host: yield* ProviderHost.ProviderHost,
          }),
          ...options.flavorOverrides,
        },
        ...(adapterOptions.continuationRequests
          ? { continuationRequests: adapterOptions.continuationRequests }
          : {}),
        testHooks: {
          afterPromptCallback: () => Queue.offer(promptCallbacks, undefined),
          onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledFinalizes, debounce),
          afterPromptSettledWithBackgroundWork: () =>
            Queue.offer(promptSettledWithBackgroundWork, undefined),
          onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
          onDetachedCommandHoldCheck: (outcome) => Queue.offer(detachedCommandHoldChecks, outcome),
          onParkedSubagentPollSleep: (asleep) =>
            Effect.asVoid(asleep ? parkedPollerAsleep.open : parkedPollerAsleep.close),
        },
      })
    : yield* makeAntigravityAdapter(adapterOptions);

  const modelSelection: ModelSelection = options.modelSelection ?? {
    instanceId,
    model: "gemini-test-low",
  };
  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-antigravity-test"),
    modelSelection,
    runtimeMode: options.runtimeMode ?? "full-access",
    interactionMode: options.interactionMode ?? "default",
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.runtimePolicy ? { runtimePolicy: options.runtimePolicy } : {}),
    ...(options.initialNativeThreadId
      ? { initialNativeThreadId: options.initialNativeThreadId }
      : {}),
  });
  const thread = options.ensureThread === false ? undefined : yield* harness.ensureThread();
  const send = (update: EffectAcpSchema.SessionUpdate, target?: FakeAcpRuntimeController) =>
    (target ?? controllers.at(-1)!).emitSessionUpdate(
      normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
    );

  return {
    adapter,
    harness,
    thread: thread!,
    instanceId,
    threadId,
    modelSelection,
    controller: () => controllers.at(-1)!,
    spawnCount: () => spawnCount,
    send,
    offers,
    offered,
    scheduledFinalizes,
    promptSettledWithBackgroundWork,
    promptCallbacks,
    inactivityChecks,
    detachedCommandHoldChecks,
    /** Runs the parked-subagent poller's next read; advancing during a real file read would skip it. */
    pollParkedSubagents: Effect.andThen(parkedPollerAsleep.await, TestClock.adjust("3 seconds")),
    continuation: { createdBy: "agent" as const, creationSource: "provider" as const },
  };
});

/** Opens an Antigravity harness whose first prompt emits a running command or detached child. */
const openRunningCommand = Effect.fn("openRunningCommand")(function* (
  commandInput: Record<string, unknown>,
  options: {
    readonly profileDirectory?: string;
    readonly detachedChild?: boolean;
    readonly agentVersion?: string;
    readonly holdsFirstPrompt?: boolean;
    readonly initialToolCalls?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
    readonly skipInitialReply?: boolean;
    readonly skipInitialUsage?: boolean;
    readonly commandTitle?: string;
    readonly hasPendingReply?: () => Effect.Effect<boolean>;
    readonly readBackgroundCommandActivity?: NonNullable<
      ReturnType<typeof makeAntigravityAcpAdapterFlavor>["readBackgroundCommandActivity"]
    >;
    readonly onFollowUpPrompt?: (input: {
      readonly attempt: number;
      readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
      readonly send: (
        update: EffectAcpSchema.SessionUpdate,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    }) => Effect.Effect<EffectAcpSchema.PromptResponse | undefined, EffectAcpErrors.AcpError>;
  } = {},
) {
  const command = {
    toolCallId: "call_fetch",
    kind: "execute",
    title: options.commandTitle ?? "node fetch_throughput.mjs",
    rawInput: { CommandLine: "node fetch_throughput.mjs", ...commandInput },
  } as const;
  const steered = yield* Deferred.make<void>();
  const releaseSteer = yield* Deferred.make<void>();
  const prompts: Array<{
    readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
    readonly released: Deferred.Deferred<void> | undefined;
  }> = [];

  const agy = yield* openAgyHarness({
    ...(options.profileDirectory ? { profileDirectory: options.profileDirectory } : {}),
    ...(options.agentVersion ? { agentVersion: options.agentVersion } : {}),
    ...(options.hasPendingReply || options.readBackgroundCommandActivity
      ? {
          flavorOverrides: {
            ...(options.hasPendingReply
              ? { hasPendingReply: () => options.hasPendingReply!() }
              : {}),
            ...(options.readBackgroundCommandActivity
              ? { readBackgroundCommandActivity: options.readBackgroundCommandActivity }
              : {}),
          },
        }
      : {}),
    runtime: {
      onPrompt: Effect.fn("runningCmd.onPrompt")(function* (payload, promptOptions, ctrl) {
        const emitNorm = (update: EffectAcpSchema.SessionUpdate) =>
          ctrl.emitSessionUpdate(
            normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
          );
        prompts.push({ prompt: payload.prompt, released: promptOptions?.released });
        if (prompts.length > 1) {
          yield* Deferred.succeed(steered, undefined);
          if (options.onFollowUpPrompt) {
            const handled = yield* options.onFollowUpPrompt({
              attempt: prompts.length - 1,
              prompt: payload.prompt,
              send: emitNorm,
            });
            if (handled !== undefined) return handled;
          }
          yield* Deferred.await(releaseSteer);
          return END_TURN;
        }
        if (options.initialToolCalls !== undefined) {
          for (const toolUpdate of options.initialToolCalls) yield* emitNorm(toolUpdate);
        } else {
          yield* emitNorm(
            options.detachedChild
              ? u.tc("call_research", "Run invoke_subagent", "other", "completed", {
                  TypeName: "research",
                  Role: "Researcher",
                  Prompt: "Read it",
                })
              : ({
                  sessionUpdate: "tool_call",
                  ...command,
                  status: "in_progress",
                } as EffectAcpSchema.SessionUpdate),
          );
        }
        if (options.skipInitialReply !== true)
          yield* emitNorm(u.msg("I'll render once the fetch finishes."));
        if (options.skipInitialUsage !== true) yield* emitNorm(AGY_USAGE);
        if (options.holdsFirstPrompt === true) yield* Deferred.await(steered);
        return END_TURN;
      }),
    },
  });

  const awaitPromptSettled = () =>
    agy.harness.awaitEventOf(
      "turn_item.updated",
      (e) => e.turnItem.type === "assistant_message" && e.turnItem.status === "completed",
      "prompt settled",
    );

  return {
    ...agy,
    command,
    prompts,
    awaitPromptSettled,
    releaseSteer: Deferred.succeed(releaseSteer, undefined),
  };
});

describe("AntigravityAdapter compaction", () => {
  it.effect.each([
    { nativeGoals: true, compact: false },
    { nativeGoals: false, compact: true },
  ])(
    "negotiates native goals ($nativeGoals) and advertised compaction ($compact)",
    ({ nativeGoals, compact }) =>
      Effect.gen(function* () {
        const goalSupport = yield* Ref.make(false);
        const consumeStartup = yield* Deferred.make<void>();
        const startupMilestone = yield* Deferred.make<void>();
        const workspaceCommands = yield* Ref.make<{
          readonly names: ReadonlyArray<string>;
          readonly cwd: string;
        } | null>(null);
        const commandNames = compact ? ["compact"] : ["plan", "logout"];
        let capturedController: FakeAcpRuntimeController | undefined;

        const adapter = yield* makeAntigravityAdapter({
          instanceId: ProviderInstanceId.make("antigravity-compaction-test"),
          selfInvocation: yield* resolveSelfInvocation(),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          supportsNativeGoals: Ref.get(goalSupport).pipe(
            Effect.tap(() => Deferred.succeed(startupMilestone, undefined)),
          ),
          onSessionEvent: (event, cwd) =>
            event._tag === "AvailableCommandsUpdated"
              ? Deferred.await(consumeStartup).pipe(
                  Effect.andThen(Ref.set(goalSupport, nativeGoals)),
                  Effect.andThen(
                    Ref.set(workspaceCommands, {
                      names: event.availableCommands.map((c) => c.name),
                      cwd,
                    }),
                  ),
                )
              : Effect.void,
          makeRuntime: (input) =>
            Effect.gen(function* () {
              const fake = yield* makeFakeAcpRuntime({
                sessionId: SESSION_ID,
                initializeResult: agyInit(),
                configOptions: agyConfigOptions(),
                modes: agyModes(),
                models: agyModels(),
                onStart: Effect.fn("compact.onStart")(function* (ctrl) {
                  yield* ctrl.emitAvailableCommands(
                    commandNames.map((name) => ({ name, description: `${name} command` })),
                  );
                  return agyStartResult();
                }),
                onPrompt: () => Effect.succeed(END_TURN),
              });
              capturedController = fake.controller;
              const rt = fake.attach(input);
              return {
                ...rt,
                drainEvents: Deferred.succeed(startupMilestone, undefined).pipe(
                  Effect.andThen(rt.drainEvents),
                ),
              };
            }),
        });

        const opening = yield* AdapterHarness.open(adapter, {
          model: "gemini-test-low",
          runtimeMode: "full-access",
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(startupMilestone);
        yield* Deferred.succeed(consumeStartup, undefined);
        const harness = yield* Fiber.join(opening);

        assert.deepEqual(yield* Ref.get(workspaceCommands), {
          names: commandNames,
          cwd: process.cwd(),
        });
        assert.isDefined(harness.session.compactThread);
        assert.equal(harness.capabilities.turns.supportsNativeGoals, nativeGoals);
        assert.equal((yield* adapter.getCapabilities()).turns.supportsNativeGoals, nativeGoals);

        const thread = yield* harness.ensureThread();
        if (compact) {
          const turn = yield* thread.compact("Compact the conversation.");
          assert.equal((yield* turn.awaitTerminal()).status, "completed");
          assert.isTrue(
            harness
              .turnItems(turn)
              .some((i) => i.type === "compaction" && i.status === "completed"),
          );
        } else {
          const error = yield* thread.compact("Compact the conversation.").pipe(Effect.flip);
          assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
          assert.instanceOf(error.cause, ProviderAdapter.ProviderCompactionUnsupportedError);
        }
        assert.deepEqual(
          capturedController!.prompts().map((p) => p.prompt),
          compact ? [[{ type: "text", text: "/compact" }]] : [],
        );

        yield* thread.turn("/goal Count to 3");
        assert.deepEqual(
          harness
            .eventsOf("provider_thread.updated")
            .flatMap((e) => (e.providerThread.goal !== undefined ? [e.providerThread.goal] : [])),
          nativeGoals ? [{ objective: "Count to 3", status: "active" }, null] : [],
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter profile MCP wait", () => {
  it.live.each(["ready", "stopped"] as const)(
    "keeps another process's cache from releasing a prompt that is $0",
    (outcome) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.makeDirectory(path.join(profileDirectory, "config"));
        yield* fileSystem.writeFileString(
          path.join(profileDirectory, "config", "mcp_config.json"),
          '{"mcpServers":{"slow":{"command":"x"},"disabled":{"disabled":true}}}',
        );
        yield* fileSystem.makeDirectory(
          path.join(profileDirectory, "antigravity-acp", "mcp", "slow"),
          { recursive: true },
        );
        const checked = Promise.withResolvers<void>();
        let serverReady = false;
        const requests: Array<string | undefined> = [];
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const srv = NodeHttp.createServer((request, response) => {
                  requests.push(request.url);
                  response.setHeader("Content-Type", "application/json");
                  response.end(
                    encodeJson({
                      states: [
                        {
                          spec: { serverName: "slow" },
                          status: serverReady
                            ? "MCP_SERVER_STATUS_READY"
                            : "MCP_SERVER_STATUS_PENDING",
                        },
                      ],
                    }),
                  );
                  checked.resolve();
                });
                srv.listen(0, "127.0.0.1", () => resolve(srv));
              }),
          ),
          (srv) =>
            Effect.sync(() => {
              srv.close();
              srv.closeAllConnections();
            }),
        );
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

        const calls: Array<string> = [];
        const inner = {
          prompt: () => Effect.sync(() => calls.push("prompt")).pipe(Effect.as(END_TURN)),
          cancel: Effect.sync(() => void calls.push("cancel")),
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
        const flavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("antigravity-mcp-wait-test"),
          random,
          fileSystem,
          path,
          host: undefined as never,
          selfInvocation: undefined as never,
          makeRuntime: ({ profileMcpLogFile }) =>
            Effect.gen(function* () {
              assert.isDefined(profileMcpLogFile);
              yield* fileSystem.makeDirectory(path.dirname(profileMcpLogFile!), {
                recursive: true,
              });
              yield* fileSystem.writeFileString(
                profileMcpLogFile!,
                `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
              );
              return inner;
            }).pipe(Effect.orDie),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          profileDirectory,
        });
        const runtime = yield* flavor.makeRuntime({
          cwd: profileDirectory,
          mcpServers: [],
        } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
        const dispatched = yield* Deferred.make<void>();
        const prompt = yield* Effect.forkChild(runtime.prompt({ prompt: [] }, { dispatched }), {
          startImmediately: true,
        });

        yield* Effect.promise(() => checked.promise);
        assert.deepEqual(calls, []);
        assert.deepEqual(requests, [
          "/exa.language_server_pb.LanguageServerService/GetMcpServerStates",
        ]);
        if (outcome === "stopped") {
          yield* runtime.cancel;
          assert.deepEqual(yield* Fiber.join(prompt), { stopReason: "cancelled" });
          assert.isTrue(yield* Deferred.isDone(dispatched));
          assert.deepEqual(calls, ["cancel"]);
        } else {
          serverReady = true;
          assert.deepEqual(yield* Fiber.join(prompt), END_TURN);
          assert.lengthOf(requests, 2);
          assert.deepEqual(calls, ["prompt"]);
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // regression: #57798 a steer sent while the first prompt waits on profile MCP overtook it
  it.live("sends a steer after the prompt that was already waiting on profile MCP", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(path.join(profileDirectory, "config"));
      yield* fileSystem.writeFileString(
        path.join(profileDirectory, "config", "mcp_config.json"),
        '{"mcpServers":{"slow":{"command":"x"}}}',
      );
      const checked = Promise.withResolvers<void>();
      let serverReady = false;
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const srv = NodeHttp.createServer((_request, response) => {
                response.setHeader("Content-Type", "application/json");
                response.end(
                  encodeJson({
                    states: [
                      {
                        spec: { serverName: "slow" },
                        status: serverReady
                          ? "MCP_SERVER_STATUS_READY"
                          : "MCP_SERVER_STATUS_PENDING",
                      },
                    ],
                  }),
                );
                checked.resolve();
              });
              srv.listen(0, "127.0.0.1", () => resolve(srv));
            }),
        ),
        (srv) =>
          Effect.sync(() => {
            srv.close();
            srv.closeAllConnections();
          }),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

      const sent: Array<string> = [];
      const inner = {
        prompt: (payload: { prompt: ReadonlyArray<{ text?: string }> }) =>
          Effect.sync(() => sent.push(payload.prompt[0]?.text ?? "")).pipe(Effect.as(END_TURN)),
        cancel: Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-mcp-order-test"),
        random,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: ({ profileMcpLogFile }) =>
          Effect.gen(function* () {
            yield* fileSystem.makeDirectory(path.dirname(profileMcpLogFile!), {
              recursive: true,
            });
            yield* fileSystem.writeFileString(
              profileMcpLogFile!,
              `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
            );
            return inner;
          }).pipe(Effect.orDie),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      const runtime = yield* flavor.makeRuntime({
        cwd: profileDirectory,
        mcpServers: [],
      } as unknown as Parameters<typeof flavor.makeRuntime>[0]);

      const first = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "A: the original prompt" }] }),
        { startImmediately: true },
      );
      yield* Effect.promise(() => checked.promise);
      // The profile MCP server settles between the first prompt's polls, as the steer arrives.
      serverReady = true;
      const steer = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "B: a steer about A" }] }),
        { startImmediately: true },
      );
      yield* Fiber.join(first);
      yield* Fiber.join(steer);

      assert.deepEqual(sent, ["A: the original prompt", "B: a steer about A"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // regression: #57798 agy takes concurrent prompts in any order, so dispatch alone was too early
  it.effect("holds a steer until agy works on the prompt before it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      const log: Array<string> = [];
      const firstArrived = yield* Deferred.make<void>();
      const finishFirst = yield* Deferred.make<void>();
      let emit: Parameters<
        AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
      >[0] = () => Effect.void;
      const inner = {
        prompt: (
          payload: { prompt: ReadonlyArray<{ text?: string }> },
          options?: { dispatched?: Deferred.Deferred<void> },
        ) =>
          Effect.gen(function* () {
            const text = payload.prompt[0]?.text ?? "";
            if (text === "A") {
              yield* Deferred.succeed(firstArrived, undefined);
              // TestClock.adjust waits for everything this wake sets off, B included.
              yield* Effect.sleep("1 second");
            }
            log.push(text);
            if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
            if (text === "A") yield* Deferred.await(finishFirst);
            return END_TURN;
          }),
        cancel: Effect.void,
        handleSessionUpdate: (handler: typeof emit) => Effect.sync(() => void (emit = handler)),
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-steer-order-test"),
        random,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: () => Effect.succeed(inner),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      const runtime = yield* flavor.makeRuntime({
        cwd: profileDirectory,
        mcpServers: [],
      } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
      yield* runtime.handleSessionUpdate(() => Effect.void);

      const first = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "A" }] }),
        { startImmediately: true },
      );
      yield* Deferred.await(firstArrived);
      const steer = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "B" }] }),
        { startImmediately: true },
      );
      yield* TestClock.adjust("1 second");
      log.push("agy works on A");
      yield* emit({
        sessionId: SESSION_ID,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "..." } },
      });
      yield* Fiber.join(steer);
      yield* Deferred.succeed(finishFirst, undefined);
      yield* Fiber.join(first);

      assert.deepEqual(log, ["A", "agy works on A", "B"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect("drops a steer still waiting for its turn when Stop comes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      const sent: Array<string> = [];
      const firstSent = yield* Deferred.make<void>();
      const stopFirst = yield* Deferred.make<void>();
      const inner = {
        prompt: (
          payload: { prompt: ReadonlyArray<{ text?: string }> },
          options?: { dispatched?: Deferred.Deferred<void> },
        ) =>
          Effect.gen(function* () {
            const text = payload.prompt[0]?.text ?? "";
            sent.push(text);
            if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
            if (text !== "A") return END_TURN;
            yield* Deferred.succeed(firstSent, undefined);
            yield* Deferred.await(stopFirst);
            return { stopReason: "cancelled" as const };
          }),
        cancel: Deferred.succeed(stopFirst, undefined),
        handleSessionUpdate: () => Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-steer-stop-test"),
        random,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: () => Effect.succeed(inner),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      const runtime = yield* flavor.makeRuntime({
        cwd: profileDirectory,
        mcpServers: [],
      } as unknown as Parameters<typeof flavor.makeRuntime>[0]);

      const first = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "A" }] }),
        { startImmediately: true },
      );
      yield* Deferred.await(firstSent);
      const steerDispatched = yield* Deferred.make<void>();
      const steer = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "B" }] }, { dispatched: steerDispatched }),
        { startImmediately: true },
      );
      yield* runtime.cancel;

      assert.deepEqual(yield* Fiber.join(steer), { stopReason: "cancelled" });
      assert.isTrue(yield* Deferred.isDone(steerDispatched));
      assert.deepEqual(yield* Fiber.join(first), { stopReason: "cancelled" });
      assert.deepEqual(sent, ["A"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("AntigravityAdapter session open", () => {
  it.effect("keeps an opened session open for 30 minutes of idle", () =>
    Effect.gen(function* () {
      const agy = yield* openAgyHarness();
      assert.equal(agy.harness.session.idleTimeoutMs, 30 * 60_000);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    {
      name: "browser sign-in",
      cause: acpTransportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE),
      requiresSignIn: true,
    },
    {
      name: "ACP authentication required",
      cause: EffectAcpErrors.AcpRequestError.authRequired(),
      requiresSignIn: true,
    },
    {
      name: "transport failure",
      cause: acpTransportError("Connection closed"),
      requiresSignIn: undefined,
    },
  ] as const)("classifies $name during session open", ({ cause, requiresSignIn }) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity-sign-in-test");
      const adapter = yield* makeAntigravityAdapter({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: () => Effect.fail(cause),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const error = yield* adapter
        .openSession({
          threadId: ThreadId.make("thread-antigravity-sign-in"),
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-sign-in"),
          modelSelection: { instanceId, model: "gemini-test-low" },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterOpenSessionError");
      assert.equal(
        error._tag === "ProviderAdapterOpenSessionError" && error.requiresSignIn,
        requiresSignIn,
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter client file system", () => {
  it.effect("serves confined reads and leaves edits to the agent's diff tools", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-ws-" });
      const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-out-" });
      const outsideFile = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(outsideFile, "secret");
      const attachment = path.join(host.paths.attachmentsDir, "pasted.txt");
      yield* fileSystem.writeFileString(attachment, "pasted");

      const agy = yield* openAgyHarness({ cwd: workspace });
      const attached = agy.controller().attachedInput();
      assert.isUndefined(attached.additionalDirectories);
      assert.deepEqual(attached.clientCapabilities?.fs, {
        readTextFile: true,
        writeTextFile: false,
      });
      assert.equal(attached.clientInfo?.name, "t3-code");

      const read = (
        filePath: string,
        extra?: { readonly line?: number; readonly limit?: number },
      ) => agy.controller().readTextFile({ sessionId: SESSION_ID, path: filePath, ...extra });

      const insidePath = path.join(workspace, "src", "inside.ts");
      yield* fileSystem.makeDirectory(path.dirname(insidePath), { recursive: true });
      yield* fileSystem.writeFileString(insidePath, "inside");
      assert.equal((yield* read(attachment)).content, "pasted");

      yield* fileSystem.writeFileString(insidePath, "\uFEFFfirst\né中🙂\nlast");
      assert.equal((yield* read(insidePath, { line: 2, limit: 1 })).content, "é中🙂");
      yield* fileSystem.writeFileString(insidePath, "inside");

      for (const [name, bytes] of [
        ["image.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
        ["data.bin", new Uint8Array([0x61, 0, 0x62])],
      ] as const) {
        const binaryPath = path.join(workspace, name);
        yield* fileSystem.writeFile(binaryPath, bytes);
        assert.propertyVal(yield* read(binaryPath).pipe(Effect.flip), "code", -32602);
      }

      assert.isTrue(Exit.isFailure(yield* read(outsideFile).pipe(Effect.exit)));
      const linkPath = path.join(workspace, "linked-secret.txt");
      yield* fileSystem.symlink(outsideFile, linkPath);
      assert.isTrue(Exit.isFailure(yield* read(linkPath).pipe(Effect.exit)));
      const insideLink = path.join(workspace, "inside-link.ts");
      yield* fileSystem.symlink(insidePath, insideLink);
      assert.equal((yield* read(insideLink)).content, "inside");
      assert.equal((yield* read(path.join("src", "inside.ts"))).content, "inside");
      const dotDotFile = path.join(workspace, "..notes.txt");
      yield* fileSystem.writeFileString(dotDotFile, "dotdot");
      assert.equal((yield* read(dotDotFile)).content, "dotdot");
      assert.isTrue(
        Exit.isFailure(yield* read(path.relative(workspace, outsideFile)).pipe(Effect.exit)),
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter workspace changes", () => {
  it.effect("confines file requests to the workspace of the turn in progress", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const document = ChatFileAttachment.make({
        type: "file",
        id: "native-pdf",
        name: "diagram.pdf",
        mimeType: "application/pdf",
        sizeBytes: 9,
      });
      const documentPath = host.resolveAttachmentPath(document)!;
      yield* fileSystem.writeFileString(documentPath, "%PDF-1.7");
      const workspaceA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-a-" });
      const workspaceB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-b-" });
      yield* fileSystem.writeFileString(path.join(workspaceA, "a.txt"), "from a");
      yield* fileSystem.writeFileString(path.join(workspaceB, "b.txt"), "from b");

      const promptReceived =
        yield* Deferred.make<Omit<EffectAcpSchema.PromptRequest, "sessionId">>();
      const agy = yield* openAgyHarness({
        cwd: workspaceA,
        runtime: {
          initializeResult: agyInit("1.5.11", {
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true, audio: true, embeddedContext: true },
            },
          }),
          onPrompt: (req) =>
            Deferred.succeed(promptReceived, req).pipe(Effect.andThen(Effect.never)),
        },
      });
      const turn = yield* agy.thread.startTurn("read b.txt", {
        attachments: [document],
        runtimePolicy: { cwd: workspaceB },
      });
      yield* turn.awaitStarted();
      const sent = yield* Deferred.await(promptReceived);
      assert.deepEqual(
        sent.prompt.filter((b) => b.type === "resource_link"),
        [
          {
            type: "resource_link",
            uri: (yield* path.toFileUrl(documentPath)).href,
            name: "diagram.pdf",
            mimeType: "application/pdf",
            size: 8,
          },
        ],
      );
      assert.isTrue(sent.prompt.some((b) => b.type === "text" && b.text.includes(documentPath)));
      assert.equal(
        (yield* agy
          .controller()
          .readTextFile({ sessionId: SESSION_ID, path: path.join(workspaceB, "b.txt") })).content,
        "from b",
      );
      assert.isTrue(
        Exit.isFailure(
          yield* agy
            .controller()
            .readTextFile({ sessionId: SESSION_ID, path: path.join(workspaceA, "a.txt") })
            .pipe(Effect.exit),
        ),
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("reads the folders the policy adds until they change or are removed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folderWith = Effect.fn("folderWith")(function* (name: string) {
        const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: `t3-ag-${name}-` });
        const file = path.join(folder, "note.txt");
        yield* fileSystem.writeFileString(file, `from ${name}`);
        return { folder, file };
      });
      const [primary, added, replacement, linkTarget, unrelated] = yield* Effect.all([
        folderWith("primary"),
        folderWith("added"),
        folderWith("replacement"),
        folderWith("link-target"),
        folderWith("unrelated"),
      ]);
      const linkedFolder = path.join(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-links-" }),
        "linked",
      );
      yield* fileSystem.symlink(linkTarget.folder, linkedFolder);
      const escapingLink = path.join(added.folder, "escape.txt");
      yield* fileSystem.symlink(unrelated.file, escapingLink);

      const workspacePolicy = (
        extraRoots: ReadonlyArray<string>,
      ): Partial<ProviderAdapter.ProviderAdapterRuntimePolicy> => ({
        cwd: primary.folder,
        ...(extraRoots.length === 0
          ? {}
          : {
              workspace: {
                folders: extraRoots.map((f) => ({
                  name: path.basename(f),
                  path: f,
                  isGitRepository: false,
                })),
                extraRoots,
              },
            }),
      });
      const agy = yield* openAgyHarness({
        runtimePolicy: workspacePolicy([added.folder, linkedFolder]),
      });
      const read = (filePath: string) =>
        agy
          .controller()
          .readTextFile({ sessionId: SESSION_ID, path: filePath })
          .pipe(Effect.match({ onFailure: (e) => e.message, onSuccess: (r) => r.content }));
      const outside = (filePath: string) => `Path '${filePath}' is outside the session workspace.`;
      const viaLinked = path.join(linkedFolder, "note.txt");

      assert.equal(yield* read(added.file), "from added");
      assert.equal(yield* read(viaLinked), "from link-target");
      assert.equal(yield* read(linkTarget.file), "from link-target");
      for (const denied of [escapingLink, unrelated.file, replacement.file])
        assert.equal(yield* read(denied), outside(denied));

      yield* agy.thread.turn("switch", { runtimePolicy: workspacePolicy([replacement.folder]) });
      assert.equal(yield* read(replacement.file), "from replacement");
      for (const denied of [added.file, viaLinked, linkTarget.file])
        assert.equal(yield* read(denied), outside(denied));

      yield* agy.thread.turn("clear", { runtimePolicy: workspacePolicy([]) });
      assert.equal(yield* read(replacement.file), outside(replacement.file));
      assert.equal(yield* read(primary.file), "from primary");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter silent prompts", () => {
  // regression: #44286 agy finished the reply but never answered session/prompt
  it.effect("completes a silent prompt whose session log already records the finished reply", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-ag-silent-");
      yield* profile.appendStep(14, 3, "Summarize the README.");
      const replied = yield* Deferred.make<void>();
      const agy = yield* openAgyHarness({
        profileDirectory: profile.dir,
        runtime: {
          onPrompt: Effect.fn("silent.onPrompt")(function* (_p, _o, ctrl) {
            yield* ctrl.emitSessionUpdate(
              normalizeAntigravitySessionUpdate({
                sessionId: SESSION_ID,
                update: u.msg("The README describes T3 Code."),
              }).update,
            );
            yield* profile.appendStep(15, 3, "The README describes T3 Code.");
            yield* Deferred.succeed(replied, undefined);
            return yield* Effect.never;
          }),
        },
      });
      const turn = yield* agy.thread.startTurn("Summarize the README.");
      yield* Deferred.await(replied);
      yield* TestClock.adjust("15 minutes");
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "completed", terminal.failure?.message);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter html_render pages", () => {
  it.effect("shows the page html_render published when the agent reports only a summary", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const instanceId = ProviderInstanceId.make("antigravity-html-render-test");
      const threadId = ThreadId.make("thread-antigravity-html-render");
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("env-antigravity-html-render"),
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-html-render"),
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer antigravity-html-render-token",
        browserToolsAvailable: true,
      });
      const page = (name: string) => ({
        attachmentId: `${threadId}-${name}-html`,
        title: "Revenue",
        height: 240,
      });
      const rows = Array.from({ length: 500 }, (_, row) => `<tr><td>Row ${row}</td></tr>`).join("");
      const report = { html: `<table>${rows}</table>`, title: "Revenue", height: 240 };
      const failed = { ...report, html: "<p>Revenue</p>" };
      const errored = { ...report, html: "<p>Revenue error</p>" };
      const telemetry = {
        html: `<ul>${rows.replaceAll("tr", "li")}</ul>`,
        title: "Telemetry",
        height: 411,
      };
      const proxied = { html: "<p>Proxied chart</p>", title: "Proxied", height: 300 };

      const agy = yield* openAgyHarness({
        instanceId,
        threadId,
        runtime: {
          onPrompt: Effect.fn("htmlRender.onPrompt")(function* (_p, _o, ctrl) {
            const emitNorm = (update: EffectAcpSchema.SessionUpdate) =>
              ctrl.emitSessionUpdate(
                normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
              );
            const start = (
              id: string,
              rawInput: Record<string, unknown>,
              title = "Running html_render",
            ) => emitNorm(u.tc(id, title, "other", "in_progress", rawInput));
            const finish = (id: string, status: "completed" | "failed", rawOutput?: unknown) =>
              emitNorm(u.tcu(id, status, rawOutput === undefined ? {} : { rawOutput }));

            for (const [id, input] of [
              ["published", report],
              ["unpublished", { ...report, html: "<p>Costs</p>" }],
              ["failed", failed],
              ["error", errored],
            ] as const) {
              yield* start(id, input);
            }
            yield* mcpSessions.recordHtmlRender(threadId, report, page("report"));
            yield* mcpSessions.recordHtmlRender(threadId, failed, page("failed"));
            yield* mcpSessions.recordHtmlRender(threadId, errored, page("error"));
            for (const [id, st] of [
              ["unpublished", "completed"],
              ["failed", "failed"],
              ["published", "completed"],
              ["published", "completed"],
            ] as const) {
              yield* finish(id, st, `Summary of ${id}`);
            }
            yield* finish("error", "completed", { result: { isError: true, content: [] } });
            for (const [name, input] of [
              ["failed", failed],
              ["error", errored],
            ] as const) {
              const retryId = `${name}-retry`;
              yield* start(retryId, input);
              yield* mcpSessions.recordHtmlRender(threadId, input, page(retryId));
              yield* finish(
                name,
                name === "failed" ? "failed" : "completed",
                name === "failed"
                  ? "Summary of failed"
                  : { result: { isError: true, content: [] } },
              );
              yield* finish(retryId, "completed", `Summary of ${retryId}`);
            }
            yield* mcpSessions.recordHtmlRender(threadId, report, page("replacement"));
            yield* finish("published", "completed", { htmlRender: page("replacement") });
            yield* finish("published", "completed", "Summary of published");

            yield* start(
              "agy-1.5.8",
              { ...telemetry, toolSummary: "Render telemetry" },
              "Run mcp_t3-code_html_render",
            );
            yield* mcpSessions.recordHtmlRender(threadId, telemetry, page("agy-1.5.8"));
            yield* finish("agy-1.5.8", "completed");

            yield* start(
              "tool-call-proxy",
              { name: "html_render", arguments: proxied, toolSummary: "Render proxied" },
              "Run mcp_t3-code_tool_call",
            );
            yield* mcpSessions.recordHtmlRender(threadId, proxied, page("tool-call-proxy"));
            yield* finish("tool-call-proxy", "completed");
            return END_TURN;
          }),
        },
      });
      yield* agy.thread.turn("chart the revenue");
      const tool = (nativeId: string) => {
        const item = agy.harness.turnItems().find((i) => i.nativeItemRef?.nativeId === nativeId);
        return item?.type === "dynamic_tool"
          ? {
              status: item.status,
              toolName: item.toolName,
              page: htmlRenderFromToolItem(item),
              output: item.output,
            }
          : undefined;
      };
      for (const [id, status, expectedPage, output] of [
        ["published", "completed", page("replacement"), { htmlRender: page("replacement") }],
        ["unpublished", "completed", undefined, "Summary of unpublished"],
        ["failed", "failed", undefined, "Summary of failed"],
        ["error", "completed", undefined, []],
        ...(["failed-retry", "error-retry", "agy-1.5.8", "tool-call-proxy"] as const).map(
          (n) => [n, "completed", page(n), { htmlRender: page(n) }] as const,
        ),
      ] as const) {
        assert.deepEqual(
          tool(id),
          { status, toolName: "t3-code.html_render", page: expectedPage, output },
          id,
        );
      }
      assert.deepEqual(
        agy.harness
          .eventsOf("turn_item.updated")
          .filter(
            (e) =>
              e.turnItem.type === "dynamic_tool" &&
              e.turnItem.nativeItemRef?.nativeId === "published" &&
              e.turnItem.status === "completed",
          )
          .map((e) =>
            e.turnItem.type === "dynamic_tool" ? htmlRenderFromToolItem(e.turnItem) : undefined,
          ),
        [page("report"), page("report"), page("replacement"), page("replacement")],
      );
      for (const input of [report, failed, errored, telemetry, proxied])
        assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, input), undefined);

      const attached = agy.controller().attachedInput();
      const stdioEnv =
        attached.mcpServers?.[0] && !("type" in attached.mcpServers[0])
          ? (attached.mcpServers[0].env ?? [])
          : [];
      const httpHeaders =
        attached.httpMcpServers?.[0] &&
        "type" in attached.httpMcpServers[0] &&
        attached.httpMcpServers[0].type === "http" &&
        Array.isArray(attached.httpMcpServers[0].headers)
          ? attached.httpMcpServers[0].headers
          : [];
      assert.isTrue(
        stdioEnv.some((e) => e.name === "T3_ACP_MCP_TOOL_EXPOSURE" && e.value === "deferred-proxy"),
      );
      assert.isTrue(
        httpHeaders.some(
          (e) =>
            typeof e === "object" &&
            e !== null &&
            "name" in e &&
            e.name === "t3-tool-exposure" &&
            "value" in e &&
            e.value === "deferred-proxy",
        ),
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "recovers T3 MCP tool results across omitted outputs, replays, errors, and turn boundaries",
    () =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const instanceId = ProviderInstanceId.make("antigravity-mcp-result-test");
        const threadId = ThreadId.make("thread-antigravity-mcp-result");
        let promptIndex = 0;
        let turn1Epoch = 0;
        const statusUpdate = "### Current Status\n\nAll checks are passing.";
        const inProgressText = "Streamed while running.";
        const lateText = "Confirmed on a later completion.";
        const lateErrorText = "Late explicit error.";
        const unfinishedText = "Still running when turn ended.";
        const largeShot = "A".repeat(12 * 1024 * 1024);

        const agy = yield* openAgyHarness({
          instanceId,
          threadId,
          runtime: {
            onPrompt: Effect.fn("mcpRecover.onPrompt")(function* (_p, _o, ctrl) {
              promptIndex += 1;
              const emitNorm = (update: EffectAcpSchema.SessionUpdate) =>
                ctrl.emitSessionUpdate(
                  normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
                );
              const start = (id: string, name: string, rawInput: Record<string, unknown>) =>
                emitNorm(u.tc(id, `Run mcp_t3-code_${name}`, "other", "in_progress", rawInput));
              const upd = (
                id: string,
                status: "in_progress" | "completed" | "failed",
                rawOutput?: unknown,
                extra?: Record<string, unknown>,
              ) =>
                emitNorm(
                  u.tcu(id, status, {
                    ...(rawOutput === undefined ? {} : { rawOutput }),
                    ...extra,
                  }),
                );
              const recordSend = (message: string) =>
                mcpSessions.recordToolResult(
                  threadId,
                  "send_to_user",
                  { message },
                  { sentMessage: message },
                );

              if (promptIndex === 2) {
                yield* mcpSessions.recordToolResult(
                  threadId,
                  "send_to_user",
                  { message: unfinishedText },
                  { sentMessage: unfinishedText },
                  { epoch: turn1Epoch },
                );
                yield* start("turn2-leaked-check", "send_to_user", { message: unfinishedText });
                yield* upd("turn2-leaked-check", "completed", "Summary of turn 2");
                return END_TURN;
              }
              turn1Epoch = yield* mcpSessions.toolResultEpoch(threadId);
              yield* start("send-empty", "send_to_user", {
                message: statusUpdate,
                toolSummary: "Send status update",
              });
              yield* recordSend(statusUpdate);
              yield* upd("send-empty", "completed");
              yield* upd("send-empty", "in_progress");
              yield* upd("send-empty", "completed", "Summary replay");

              yield* start("send-streaming", "send_to_user", { message: inProgressText });
              yield* recordSend(inProgressText);
              yield* upd("send-streaming", "in_progress", { sentMessage: inProgressText });
              yield* upd("send-streaming", "completed", { sentMessage: inProgressText });
              yield* start("send-streaming-unpublished", "send_to_user", {
                message: inProgressText,
              });
              yield* upd("send-streaming-unpublished", "completed");

              yield* start("send-errored", "send_to_user", { message: "Denied" });
              yield* upd("send-errored", "completed", {
                result: {
                  isError: true,
                  structuredContent: { sentMessage: "Denied" },
                  content: [{ type: "text", text: "Denied by policy" }],
                },
              });
              yield* upd("send-errored", "completed", "Summary of denied");

              yield* start("send-late", "send_to_user", { message: lateText });
              yield* upd("send-late", "completed");
              yield* recordSend(lateText);
              yield* upd("send-late", "completed", { sentMessage: lateText });
              yield* start("send-late-unpublished", "send_to_user", { message: lateText });
              yield* upd("send-late-unpublished", "completed");

              yield* start("send-late-error", "send_to_user", { message: lateErrorText });
              yield* upd("send-late-error", "completed");
              yield* mcpSessions.recordToolResult(
                threadId,
                "send_to_user",
                { message: lateErrorText },
                { isError: true },
              );
              yield* upd("send-late-error", "completed", {
                result: { isError: true, content: [{ type: "text", text: "Denied late" }] },
              });
              yield* start("send-late-error-sibling", "send_to_user", { message: lateErrorText });
              yield* upd("send-late-error-sibling", "completed");

              yield* start("send-late-args", "send_to_user", {});
              yield* recordSend("First args");
              yield* upd("send-late-args", "completed");
              yield* upd("send-late-args", "completed", undefined, {
                rawInput: { message: "First args" },
              });
              yield* recordSend("Second args");
              yield* upd("send-late-args", "completed", "Summary of second", {
                rawInput: { message: "Second args" },
              });

              yield* start("send-bare-fail", "send_to_user", { message: "Shared ready" });
              yield* start("send-bare-fail-sibling", "send_to_user", { message: "Shared ready" });
              yield* recordSend("Shared ready");
              yield* upd("send-bare-fail", "failed");
              yield* upd("send-bare-fail-sibling", "completed");

              yield* start("recording-stop", "preview_recording_stop", {
                toolSummary: "Stop preview recording",
              });
              yield* mcpSessions.recordToolResult(
                threadId,
                "preview_recording_stop",
                {},
                { id: `${threadId}-rec-1` },
              );
              yield* upd("recording-stop", "completed");

              yield* start("snapshot", "preview_snapshot", { includeImage: true });
              yield* mcpSessions.recordToolResult(
                threadId,
                "preview_snapshot",
                { includeImage: true },
                { content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] },
              );
              yield* upd("snapshot", "completed");

              for (const tabId of ["tab-1", "tab-2", "tab-3"]) {
                yield* start(`large-${tabId}`, "preview_snapshot", { tabId });
                yield* mcpSessions.recordToolResult(
                  threadId,
                  "preview_snapshot",
                  { tabId },
                  { content: [{ type: "image", mimeType: "image/png", data: largeShot }] },
                );
                yield* upd(`large-${tabId}`, "completed");
              }
              yield* start("send-unfinished", "send_to_user", { message: unfinishedText });
              yield* recordSend(unfinishedText);
              return END_TURN;
            }),
          },
        });
        const turn1 = (yield* agy.thread.turn("turn 1")).turn;
        const turn2 = (yield* agy.thread.turn("turn 2")).turn;
        const toolOf = (turn: AdapterHarness.TurnHandle, nativeId: string) => {
          const item = agy.harness
            .turnItems(turn)
            .find((i) => i.nativeItemRef?.nativeId === nativeId);
          return item?.type === "dynamic_tool" ? item : undefined;
        };
        const completedUpdatesOf = (nativeId: string) =>
          agy.harness
            .eventsOf("turn_item.updated")
            .flatMap((e) =>
              e.turnItem.runId === turn1.runId &&
              e.turnItem.type === "dynamic_tool" &&
              e.turnItem.nativeItemRef?.nativeId === nativeId &&
              e.turnItem.status === "completed"
                ? [e.turnItem]
                : [],
            );

        assert.deepEqual(completedUpdatesOf("send-empty").map(sentMessageFromToolItem), [
          statusUpdate,
          statusUpdate,
        ]);
        const erroredUpdates = completedUpdatesOf("send-errored");
        assert.strictEqual(erroredUpdates.length, 2);
        for (const upd of erroredUpdates) {
          assert.strictEqual(compactDynamicToolOutput(upd.output)?.isError, true);
          assert.include(encodeJson(upd.output), "Denied by policy");
          assert.strictEqual(sentMessageFromToolItem(upd), undefined);
        }
        for (const [turn, id, expected] of [
          [turn1, "send-streaming", inProgressText],
          [turn1, "send-streaming-unpublished", undefined],
          [turn1, "send-late", lateText],
          [turn1, "send-late-unpublished", undefined],
          [turn1, "send-late-args", "Second args"],
          [turn1, "send-bare-fail-sibling", "Shared ready"],
          [turn1, "send-unfinished", undefined],
          [turn2, "turn2-leaked-check", undefined],
        ] as const) {
          assert.strictEqual(sentMessageFromToolItem(toolOf(turn, id)!), expected, id);
        }
        assert.strictEqual(toolOf(turn1, "send-late-error-sibling")?.output, undefined);
        assert.strictEqual(
          previewRecordingIdFromToolItem(toolOf(turn1, "recording-stop")!),
          `${threadId}-rec-1`,
        );
        assert.deepEqual(toolOutputImages(toolOf(turn1, "snapshot")?.output), [
          { mimeType: "image/png", data: "AAAA" },
        ]);
        assert.isTrue(yield* mcpSessions.areToolResultImagesRecovered(instanceId));
        assert.deepEqual(
          ["tab-1", "tab-2", "tab-3"].map((t) =>
            toolOutputImages(toolOf(turn1, `large-${t}`)?.output).map((img) => img.data?.length),
          ),
          [[largeShot.length], [largeShot.length], [undefined]],
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

/**
 * A session whose prompt reports one running command and returns end_turn, as agy 1.5.11 does
 * for `run_command` once `WaitMsBeforeAsync` passes. The test sends every later frame.
 */
const openSessionWithRunningCommand = Effect.fn("openSessionWithRunningCommand")(function* (
  commandInput: Record<string, unknown>,
  /** The prompt launches one agy 1.5 subagent instead; its records live below this profile. */
  detachedChildProfile?: string,
  /** agy 1.5.11 answers a steered prompt once the next one arrives, which runs to `releaseSteer`. */
  steering?: { readonly agentVersion: string; readonly holdsFirstPrompt: boolean },
  options?: {
    readonly profileDirectory?: string;
    readonly initialToolCalls?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
    readonly skipInitialReply?: boolean;
    readonly skipInitialUsage?: boolean;
    readonly runtimeMode?: "full-access" | "approval-required";
    readonly hasPendingReply?: () => Effect.Effect<boolean>;
    readonly onPrompt?: (input: {
      readonly ordinal: number;
      readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
      readonly send: (
        update: EffectAcpSchema.SessionUpdate,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
      readonly usage: {
        readonly sessionUpdate: "usage_update";
        readonly used: number;
        readonly size: number;
      };
      readonly steered: Deferred.Deferred<void>;
      readonly releaseSteer: Deferred.Deferred<void>;
    }) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
    readonly onSteerPrompt?: (input: {
      readonly attempt: number;
      readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
      readonly send: (
        update: EffectAcpSchema.SessionUpdate,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    }) => Effect.Effect<EffectAcpSchema.PromptResponse | undefined, EffectAcpErrors.AcpError>;
    readonly steerDispatchGate?: {
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    };
    /** Finalization pauses here between marking the turn finalized and clearing it. */
    readonly finalizeGate?: {
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    };
    /** Trailing transcript reads pause here while holding transcriptDrainPermit. */
    readonly trailingTranscriptGate?: {
      readonly armed: Ref.Ref<boolean>;
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
      readonly reconcileChecked: Deferred.Deferred<void>;
    };
  },
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
  let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
  let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
  const send = (update: EffectAcpSchema.SessionUpdate) =>
    sessionUpdate === undefined
      ? Effect.die("the adapter must handle session updates")
      : sessionUpdate(normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }));
  const command = {
    toolCallId: "call_fetch",
    kind: "execute",
    title: "node fetch_throughput.mjs",
    rawInput: { CommandLine: "node fetch_throughput.mjs", ...commandInput },
  } as const;
  let cancels = 0;
  let runtimeStarts = 0;
  const prompts: Array<{
    readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
    readonly released: Deferred.Deferred<void> | undefined;
  }> = [];
  const steered = yield* Deferred.make<void>();
  const releaseSteer = yield* Deferred.make<void>();
  let terminate: AntigravityAdapterRuntimeInput["onTermination"];
  const usage = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const scheduledFinalizes = yield* Queue.unbounded<Duration.Input>();
  const promptSettledWithBackgroundWork = yield* Queue.unbounded<void>();
  const instanceId = ProviderInstanceId.make("antigravity-wake-test");
  const threadId = ThreadId.make("thread-antigravity-wake");
  const selfInvocation = yield* resolveSelfInvocation();
  const profileDirectory = options?.profileDirectory ?? detachedChildProfile;
  const adapterOptions: AntigravityAdapterOptions = {
    instanceId,
    selfInvocation,
    continuationRequests: { offer: (request) => Effect.sync(() => void offers.push(request)) },
    makeRuntime: (input) => {
      runtimeStarts += 1;
      terminate = input.onTermination;
      return makeAntigravityAcpRuntime({
        ...input,
        childProcessSpawner,
        spawn: {
          command: process.execPath,
          args: [mockAgentPath],
          cwd: input.cwd,
          env: {
            T3_ACP_ANTIGRAVITY: "1",
            ...(steering === undefined ? {} : { T3_ACP_AGENT_VERSION: steering.agentVersion }),
          },
        },
      }).pipe(
        Effect.provideService(SecureRandom.SecureRandom, crypto),
        Effect.map((runtime): RuntimeService => ({
          ...runtime,
          cancel: Effect.sync(() => {
            cancels += 1;
          }),
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              sessionUpdate = handler;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
          prompt: (payload, promptOptions) =>
            Effect.gen(function* () {
              prompts.push({ prompt: payload.prompt, released: promptOptions?.released });
              if (prompts.length > 1 && options?.steerDispatchGate !== undefined) {
                yield* Deferred.succeed(options.steerDispatchGate.reached, undefined);
                yield* Deferred.await(options.steerDispatchGate.release);
              }
              if (promptOptions?.dispatched !== undefined) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              if (options?.onPrompt !== undefined && prompts.length > 1) {
                return yield* options.onPrompt({
                  ordinal: prompts.length,
                  prompt: payload.prompt,
                  send,
                  usage,
                  steered,
                  releaseSteer,
                });
              }
              if (prompts.length > 1) {
                yield* Deferred.succeed(steered, undefined);
                if (options?.onSteerPrompt !== undefined) {
                  const handled = yield* options.onSteerPrompt({
                    attempt: prompts.length - 1,
                    prompt: payload.prompt,
                    send,
                  });
                  if (handled !== undefined) return handled;
                }
                yield* Deferred.await(releaseSteer);
                return { stopReason: "end_turn" as const };
              }
              if (options?.initialToolCalls !== undefined) {
                for (const toolUpdate of options.initialToolCalls) {
                  yield* send(toolUpdate);
                }
              } else {
                yield* send(
                  detachedChildProfile === undefined
                    ? { sessionUpdate: "tool_call", ...command, status: "in_progress" }
                    : {
                        sessionUpdate: "tool_call",
                        toolCallId: "call_research",
                        kind: "other",
                        title: "Run invoke_subagent",
                        status: "completed",
                        rawInput: { TypeName: "research", Role: "Researcher", Prompt: "Read it" },
                      },
                );
              }
              if (options?.skipInitialReply !== true) {
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "I'll render once the fetch finishes." },
                });
              }
              if (options?.skipInitialUsage !== true) yield* send(usage);
              if (steering?.holdsFirstPrompt === true) yield* Deferred.await(steered);
              return { stopReason: "end_turn" as const };
            }),
        })),
      );
    },
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    ...(profileDirectory === undefined ? {} : { profileDirectory }),
  };
  const finalizeGate = options?.finalizeGate;
  const trailingTranscriptGate = options?.trailingTranscriptGate;
  const baseFlavor =
    options === undefined
      ? undefined
      : makeAntigravityAcpAdapterFlavor({
          ...adapterOptions,
          random: crypto,
          fileSystem: yield* FileSystem.FileSystem,
          path,
          host: yield* ProviderHost.ProviderHost,
        });
  const adapter =
    baseFlavor === undefined
      ? yield* makeAntigravityAdapter(adapterOptions)
      : yield* makeAcpAdapter({
          instanceId,
          flavor: {
            ...baseFlavor,
            ...(options?.hasPendingReply === undefined
              ? {}
              : { hasPendingReply: () => options.hasPendingReply!() }),
            ...(finalizeGate === undefined
              ? {}
              : {
                  executedModel: () =>
                    Deferred.succeed(finalizeGate.reached, undefined).pipe(
                      Effect.andThen(Deferred.await(finalizeGate.release)),
                      Effect.as(undefined),
                    ),
                }),
            ...(trailingTranscriptGate === undefined
              ? {}
              : {
                  ...(baseFlavor.readSubagentTranscript === undefined
                    ? {}
                    : {
                        readSubagentTranscript: (readInput) =>
                          Effect.gen(function* () {
                            if (
                              readInput.finalize &&
                              (yield* Ref.get(trailingTranscriptGate.armed))
                            ) {
                              yield* Ref.set(trailingTranscriptGate.armed, false);
                              yield* Deferred.succeed(trailingTranscriptGate.reached, undefined);
                              yield* Deferred.await(trailingTranscriptGate.release);
                            }
                            return yield* baseFlavor.readSubagentTranscript!(readInput);
                          }),
                      }),
                  ...(baseFlavor.subagentsOutlivingPrompt === undefined
                    ? {}
                    : {
                        subagentsOutlivingPrompt: (queryInput) =>
                          baseFlavor.subagentsOutlivingPrompt!(queryInput).pipe(
                            Effect.tap((working) =>
                              Effect.gen(function* () {
                                if (
                                  working.atWork.length > 0 &&
                                  (yield* Deferred.isDone(trailingTranscriptGate.reached))
                                ) {
                                  yield* Deferred.succeed(
                                    trailingTranscriptGate.reconcileChecked,
                                    undefined,
                                  );
                                }
                              }),
                            ),
                          ),
                      }),
                }),
          },
          selfInvocation,
          ...(adapterOptions.continuationRequests === undefined
            ? {}
            : { continuationRequests: adapterOptions.continuationRequests }),
          testHooks: {
            onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledFinalizes, debounce),
            afterPromptSettledWithBackgroundWork: () =>
              Queue.offer(promptSettledWithBackgroundWork, undefined),
          },
        });
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: options?.runtimeMode ?? "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "gemini-test-low" } as const;
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-antigravity-wake"),
    modelSelection,
    runtimePolicy,
  });
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  yield* session.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const until = (done: (event: ProviderAdapter.ProviderAdapterEvent) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<ProviderAdapter.ProviderAdapterEvent> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (done(event)) return seen;
      }
    });
  const providerThread = yield* session.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy,
  });
  const now = yield* DateTime.now;
  const startTurn = (ordinal: number, continuation: boolean) =>
    session.startTurn({
      appThread: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project-antigravity-wake"),
        title: "Antigravity wake",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run-antigravity-wake-${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`attempt-antigravity-wake-${ordinal}`),
      rootNodeId: NodeId.make(`node-antigravity-wake-${ordinal}`),
      providerThread,
      message: {
        ...(continuation
          ? { createdBy: "agent" as const, creationSource: "provider" as const }
          : { createdBy: "user" as const, creationSource: "web" as const }),
        messageId: MessageId.make(`message-antigravity-wake-${ordinal}`),
        text: "chart the throughput",
        attachments: [],
      },
      modelSelection,
      runtimePolicy,
    });

  return {
    session,
    providerThread,
    threadId,
    command,
    usage,
    offers,
    scheduledFinalizes,
    promptSettledWithBackgroundWork,
    send,
    events,
    startTurn,
    until,
    throughTerminal: until((event) => event.type === "turn.terminal"),
    // The reply before end_turn closes when the prompt settles, held open or not.
    throughPromptSettled: until(
      (event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.status === "completed",
    ),
    requestPermission: (...args: Parameters<NonNullable<typeof requestPermission>>) =>
      requestPermission === undefined
        ? Effect.die("the adapter must handle permission requests")
        : requestPermission(...args),
    cancels: () => cancels,
    runtimeStarts: () => runtimeStarts,
    prompts,
    releaseFirstPrompt: Deferred.succeed(steered, undefined),
    releaseSteer: Deferred.succeed(releaseSteer, undefined),
    runtimeDies: Effect.suspend(
      () =>
        terminate?.(
          new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
        ) ?? Effect.die("the adapter must watch its runtime"),
    ),
  };
});

describe("AntigravityAdapter work after the prompt ends", () => {
  it.effect("continues in one run when a finished daemon wakes the agent", () =>
    Effect.gen(function* () {
      const agy = yield* openRunningCommand({ IsDaemon: true, WaitMsBeforeAsync: 500 });
      assert.equal((yield* agy.thread.turn("chart")).terminal.status, "completed");

      yield* agy.send(u.cmdDone(agy.command));
      assert.lengthOf(agy.offers, 1);
      const followUp = {
        toolCallId: "call_analyze",
        kind: "execute",
        title: "node analyze.mjs",
      } as const;
      const permFiber = yield* agy
        .controller()
        .requestPermission({
          sessionId: SESSION_ID,
          toolCall: { ...followUp, status: "pending" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
      const cont = yield* agy.thread.startTurn("chart", agy.continuation);
      assert.deepEqual(yield* Fiber.join(permFiber), {
        outcome: { outcome: "selected", optionId: "allow" },
      });

      yield* TestClock.adjust("10 seconds");
      yield* agy.send({ sessionUpdate: "tool_call", ...followUp, status: "completed" });
      yield* agy.send(u.msg("Here is the chart."));
      yield* TestClock.adjust("10 seconds");
      yield* agy.send(AGY_USAGE);
      yield* TestClock.adjust("3 seconds");
      assert.equal((yield* cont.awaitTerminal()).status, "completed");
      assert.isTrue(agy.harness.turnItems(cont).some((i) => i.type === "assistant_message"));
      assert.equal(
        agy.harness.turnItems().find((i) => i.nativeItemRef?.nativeId === agy.command.toolCallId)
          ?.status,
        "completed",
      );
      assert.lengthOf(agy.offers, 1);
    }).pipe(Effect.provide(layerSession)),
  );

  const abortAfter = (reason: string) =>
    `E1218 09:20:17.230196  80 errorreport.go:271] write /private/session: ${reason}\nSIGABRT: abort\n` +
    "x".repeat(180000);
  it.effect.each([
    { name: "no space left on device", log: abortAfter("no space left on device"), full: true },
    { name: "database or disk is full", log: abortAfter("database or disk is full"), full: true },
    { name: "permission denied", log: abortAfter("permission denied"), full: false },
    {
      name: "a log cut off by the full disk",
      log:
        "E1218 21:12:33.076844  656 dbtrajectory.go:653] TRAJ_STORAGE_V1_DISK_FULL: failed to save step 2: database or disk is full\n" +
        "E1218 21:12:33.079191  656 errorreport.go:271] write /private/sess",
      full: true,
    },
  ])("classifies an agy exit after $name", ({ log, full }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const agy = yield* openAgyHarness({
        profileDirectory,
        runtime: (_, { profileMcpLogFile }) => ({
          onPrompt: () =>
            Effect.gen(function* () {
              assert.isDefined(profileMcpLogFile);
              yield* fs
                .makeDirectory(path.dirname(profileMcpLogFile!), { recursive: true })
                .pipe(Effect.orDie);
              yield* fs.writeFileString(profileMcpLogFile!, log).pipe(Effect.orDie);
              return yield* new EffectAcpErrors.AcpProcessExitedError({ code: 2 });
            }),
        }),
      });
      const turn = yield* agy.thread.startTurn("continue");
      const { failure } = yield* turn.awaitTerminal();
      // An exit with no other cause keeps the plain process code, which the crash count reads.
      assert.equal(
        failure?.code,
        full ? "provider_storage_full" : "process_exited",
        failure?.message,
      );
      assert.notInclude(failure!.message, "/private/sess");
      if (full) {
        assert.equal(failure?.retryable, false);
        assert.include(failure!.message, "Check free space");
      }
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps the run open while a command the agent waits for still runs", () =>
    Effect.gen(function* () {
      const agy = yield* openRunningCommand({ WaitMsBeforeAsync: 10000 });
      const turn = yield* agy.thread.startTurn("chart");
      yield* agy.awaitPromptSettled();
      for (const minute of [10, 20, 30]) {
        yield* TestClock.adjust("10 minutes");
        yield* agy.send({
          sessionUpdate: "tool_call_update",
          ...agy.command,
          status: "in_progress",
          rawOutput: { output: `fetched ${minute} pages` },
        });
      }
      yield* TestClock.adjust("10 minutes");
      yield* agy.send(u.cmdDone(agy.command));
      yield* TestClock.adjust("10 seconds");
      yield* agy.send(u.msg("Here is the chart."));
      yield* agy.send(AGY_USAGE);
      yield* TestClock.adjust("3 seconds");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.include(agy.harness.assistantText(turn), "Here is the chart.");
      assert.lengthOf(agy.offers, 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("settles a silent background command after the post-settle hold timeout", () =>
    Effect.gen(function* () {
      const agy = yield* openRunningCommand({ WaitMsBeforeAsync: 10000 });
      const turn = yield* agy.thread.startTurn("chart");
      yield* agy.awaitPromptSettled();
      yield* TestClock.adjust("20 minutes");
      yield* TestClock.adjust("11 minutes");
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "completed");
      assert.isNull(terminal.failure);
      assert.lengthOf(agy.offers, 0);
      const commandStatus = () =>
        agy.harness
          .turnItems(turn)
          .find((i) => i.nativeItemRef?.nativeId === agy.command.toolCallId)?.status;
      // The command still runs in agy; its own exit settles the row.
      assert.equal(commandStatus(), "running");
      // Its exit may never be reported, so it must not pin the session or block worktree switches.
      assert.isFalse(yield* agy.harness.session.hasPendingBackgroundWork!);
      assert.isTrue(yield* agy.harness.session.hasRunningDetachedCommand!);
      yield* agy.send(u.cmdDone(agy.command));
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) =>
          e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
          e.turnItem.status === "completed",
      );
      assert.isFalse(yield* agy.harness.session.hasRunningDetachedCommand!);
    }).pipe(Effect.provide(layerSession)),
  );

  // agy 1.5.17 holds session/prompt open while any non-daemon background command is alive.
  // A silent command must still settle at the 30-minute hold bound by releasing the prompt slot
  // without cancelling the agent or killing its running processes (including daemons), and a
  // later completion of that command must still wake the thread.
  it.effect(
    "settles a silent command holding session/prompt open without cancelling or restarting, and wakes on late completion",
    () =>
      Effect.gen(function* () {
        const daemon = {
          toolCallId: "call_daemon",
          kind: "execute",
          title: "wsl -d H3-FastVideo -- sleep infinity",
          rawInput: {
            CommandLine: "wsl -d H3-FastVideo -- sleep infinity",
            IsDaemon: true,
            WaitMsBeforeAsync: 500,
          },
        } as const;
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.17", holdsFirstPrompt: true },
          {
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_fetch",
                kind: "execute",
                title: "node fetch_throughput.mjs",
                status: "in_progress",
                rawInput: { CommandLine: "node fetch_throughput.mjs", WaitMsBeforeAsync: 10000 },
              },
              { sessionUpdate: "tool_call", ...daemon, status: "in_progress" },
            ],
          },
        );
        const { command, usage, offers, send, startTurn, until } = opened;
        yield* startTurn(1, false);
        const started = yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === daemon.toolCallId,
        );

        // 20 silent minutes must not settle early while the command runs.
        yield* TestClock.adjust("20 minutes");
        assert.isFalse(
          yield* Deferred.isDone(opened.prompts[0]!.released!),
          "the open prompt must stay live before the 30-minute command hold expires",
        );

        // At 30 silent minutes, the hold releases the open prompt without cancelling or restarting.
        yield* TestClock.adjust("10 minutes");
        const settled = yield* until((event) => event.type === "turn.terminal");
        const terminal = settled.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.equal(terminal?.type === "turn.terminal" && terminal.failure, null);
        assert.isTrue(
          yield* Deferred.isDone(opened.prompts[0]!.released!),
          "releasing the prompt frees the runtime for later turns without killing the agent",
        );
        assert.equal(
          opened.cancels(),
          0,
          "settling on command hold must not cancel running commands",
        );
        assert.equal(
          opened.runtimeStarts(),
          1,
          "settling on command hold must keep the runtime alive",
        );
        assert.lengthOf(offers, 0);
        const commandItem = [...started, ...settled].findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
        );
        assert.isTrue(
          commandItem?.type === "turn_item.updated" && commandItem.turnItem.status === "completed",
        );

        // Two hours later, a long silent command (such as a training run) finishes and wakes T3.
        yield* TestClock.adjust("2 hours");
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "completed",
          rawOutput: { output: "Training complete.", exit_code: 0 },
        });
        assert.lengthOf(offers, 1, "a late completion must still wake the thread");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Training finished cleanly." },
        });
        yield* send(usage);
        yield* opened.releaseFirstPrompt;
        yield* offers[0]!.dispatchIfCurrent!(Effect.void);
        yield* startTurn(2, true);
        yield* TestClock.adjust("3 seconds");
        const wakeRun = yield* until((event) => event.type === "turn.terminal");
        const wakeTerminal = wakeRun.at(-1);
        assert.equal(wakeTerminal?.type === "turn.terminal" && wakeTerminal.status, "completed");
        assert.include(JSON.stringify(wakeRun), "Training finished cleanly.");
        assert.equal(opened.runtimeStarts(), 1);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "keeps a pre-settle command with periodic progress open past the 30-minute hold bound",
    () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.17", holdsFirstPrompt: true },
        );
        const { command, usage, offers, send, startTurn, until } = opened;
        yield* startTurn(1, false);
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
        );

        for (const step of [10, 20, 30, 40]) {
          yield* TestClock.adjust("10 minutes");
          yield* send({
            sessionUpdate: "tool_call_update",
            ...command,
            status: "in_progress",
            rawOutput: { output: `epoch ${step}` },
          });
          assert.isFalse(
            yield* Deferred.isDone(opened.prompts[0]!.released!),
            `progress at ${step}m must keep the prompt open`,
          );
        }

        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "completed",
          rawOutput: { output: "Training complete.", exit_code: 0 },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Epoch 40 finished." },
        });
        yield* send(usage);
        yield* opened.releaseFirstPrompt;
        const run = yield* until((event) => event.type === "turn.terminal");
        const terminal = run.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.include(JSON.stringify(run), "Epoch 40 finished.");
        assert.isFalse(yield* Deferred.isDone(opened.prompts[0]!.released!));
        assert.equal(opened.cancels(), 0);
        assert.lengthOf(offers, 0);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "keeps a pre-settle schedule or unanswered question open past the 30-minute command hold",
    () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.17", holdsFirstPrompt: true },
          {
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_schedule",
                kind: "other",
                title: "Run schedule",
                status: "in_progress",
                rawInput: { DurationSeconds: 3600, Prompt: "Continue the task" },
              },
            ],
          },
        );
        const { usage, send, startTurn, until } = opened;
        yield* startTurn(1, false);
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call_schedule",
        );

        yield* TestClock.adjust("61 minutes");
        assert.isFalse(
          yield* Deferred.isDone(opened.prompts[0]!.released!),
          "a scheduled timer must not be settled by the command hold",
        );
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_schedule",
          status: "completed",
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Schedule resumed." },
        });
        yield* send(usage);
        yield* opened.releaseFirstPrompt;
        const run = yield* until((event) => event.type === "turn.terminal");
        const terminal = run.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.include(JSON.stringify(run), "Schedule resumed.");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "keeps an unanswered question open alongside a pre-settle silent command past 30 minutes",
    () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.17", holdsFirstPrompt: true },
        );
        const { command, usage, send, startTurn, until, requestPermission } = opened;
        yield* startTurn(1, false);
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
        );
        const question = yield* requestPermission(
          {
            sessionId: "mock-session-1",
            toolCall: { toolCallId: "interaction_1", kind: "other", title: "Which port?" },
            options: [
              { optionId: "3000", name: "3000", kind: "allow_once" },
              { optionId: "8080", name: "8080", kind: "allow_once" },
            ],
          },
          { requestId: "question-pre-settle-1", method: "session/request_permission" },
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("31 minutes");
        assert.isFalse(
          yield* Deferred.isDone(opened.prompts[0]!.released!),
          "an unanswered question must keep the prompt open past the command hold bound",
        );
        yield* Fiber.interrupt(question);
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Answered after question." },
        });
        yield* send(usage);
        yield* opened.releaseFirstPrompt;
        const run = yield* until((event) => event.type === "turn.terminal");
        const terminal = run.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.include(JSON.stringify(run), "Answered after question.");
      }).pipe(Effect.provide(layerSession)),
  );

  // While a prior turn's hung command still lives inside agy 1.5.17, subsequent turns also have
  // their session/prompt held open after replying. They must settle softly without restarting
  // the runtime (protecting live daemons), while a turn that never replies still fails at 15 min.
  it.effect(
    "settles follow-up turns softly while a prior silent command still runs, but fails a frozen turn with no reply",
    () =>
      Effect.gen(function* () {
        const prompt2Gate = yield* Deferred.make<void>();
        const prompt3Gate = yield* Deferred.make<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.17", holdsFirstPrompt: true },
          {
            onPrompt: ({ ordinal, send, usage, steered }) =>
              Effect.gen(function* () {
                if (ordinal === 2) {
                  // agy answers Turn 1's superseded prompt when Turn 2 arrives, replies to Turn 2,
                  // and keeps Turn 2's prompt open because Turn 1's leaked command is still alive.
                  yield* Deferred.succeed(steered, undefined);
                  yield* send({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Follow-up reply." },
                  });
                  yield* send(usage);
                  yield* Deferred.await(prompt2Gate);
                  return { stopReason: "end_turn" as const };
                }
                // Turn 3 simulates a genuine freeze: no reply and no usage_update.
                yield* Deferred.succeed(prompt2Gate, undefined);
                yield* Deferred.await(prompt3Gate);
                return { stopReason: "end_turn" as const };
              }),
          },
        );
        yield* opened.startTurn(1, false);
        yield* opened.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId,
        );
        yield* TestClock.adjust("30 minutes");
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");
        assert.equal(opened.runtimeStarts(), 1);

        // Turn 2 finishes replying and settles softly without failing or restarting the runtime.
        yield* opened.startTurn(2, false);
        yield* opened.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text.includes("Follow-up reply."),
        );
        yield* TestClock.adjust("15 minutes");
        const turn2Terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(turn2Terminal?.type === "turn.terminal" && turn2Terminal.status, "completed");
        assert.isTrue(yield* Deferred.isDone(opened.prompts[1]!.released!));
        assert.equal(opened.cancels(), 0);
        assert.equal(
          opened.runtimeStarts(),
          1,
          "follow-up soft settle must keep the runtime alive",
        );

        // Turn 3 sends nothing at all and must still fail on inactivity at 15 minutes.
        yield* opened.startTurn(3, false);
        yield* TestClock.adjust("15 minutes");
        const turn3Terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(turn3Terminal?.type === "turn.terminal" && turn3Terminal.status, "failed");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { label: "already reported", reported: true },
    { label: "still working", reported: false },
  ] as const)(
    "handles a pre-settle silent command alongside a native subagent that is $label",
    ({ reported }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-pre-settle-subagent-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const write = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
        yield* write(records("child-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
        });
        if (reported) {
          yield* write(records("mock-session-1", "messages"), "report.json", {
            sender: "child-1",
          });
        }
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          profile,
          { agentVersion: "1.5.17", holdsFirstPrompt: true },
          {
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_research",
                kind: "other",
                title: "Run invoke_subagent",
                status: "completed",
                rawInput: { TypeName: "research", Role: "Researcher", Prompt: "Read it" },
              },
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_fetch",
                kind: "execute",
                title: "node fetch_throughput.mjs",
                status: "in_progress",
                rawInput: { CommandLine: "node fetch_throughput.mjs", WaitMsBeforeAsync: 10000 },
              },
            ],
          },
        );
        yield* opened.startTurn(1, false);
        yield* opened.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId,
        );

        yield* TestClock.adjust("30 minutes");
        if (reported) {
          const run = yield* opened.throughTerminal;
          const terminal = run.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          assert.isTrue(yield* Deferred.isDone(opened.prompts[0]!.released!));
          assert.equal(opened.cancels(), 0);
          return;
        }

        // Wait for the 30-minute hold check's disk read to finish under the callback permit
        // before writing report.json; available_commands_update is not prompt progress.
        yield* opened.send({
          sessionUpdate: "available_commands_update",
          availableCommands: [],
        });
        yield* TestClock.adjust("5 minutes");
        assert.isFalse(
          yield* Deferred.isDone(opened.prompts[0]!.released!),
          "a still-working native subagent must keep the turn open past the command hold bound",
        );
        yield* write(records("mock-session-1", "messages"), "report.json", { sender: "child-1" });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Subagent and command both finished." },
        });
        yield* opened.send(opened.usage);
        yield* opened.releaseFirstPrompt;
        const run = yield* opened.throughTerminal;
        const terminal = run.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.include(JSON.stringify(run), "Subagent and command both finished.");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("handles two parallel background commands finishing 500 ms apart", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-race-");
      const cmd1 = {
        toolCallId: "call_gates",
        kind: "execute",
        title: "bin/gates back",
        rawInput: { CommandLine: "bin/gates back", WaitMsBeforeAsync: 10000 },
      } as const;
      const cmd2 = {
        toolCallId: "call_tests",
        kind: "execute",
        title: "bin/session test",
        rawInput: { CommandLine: "bin/session test", WaitMsBeforeAsync: 10000 },
      } as const;
      const agy = yield* openRunningCommand(
        {},
        {
          profileDirectory: profile.dir,
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...cmd1, status: "in_progress" },
            { sessionUpdate: "tool_call", ...cmd2, status: "in_progress" },
          ],
        },
      );
      const turn = yield* agy.thread.startTurn("run checks");
      yield* agy.awaitPromptSettled();

      yield* profile.writeJson(SESSION_ID, "messages", "msg-1.json", {
        id: "msg-1",
        priority: "MESSAGE_PRIORITY_HIGH",
        sender: `${SESSION_ID}/task-1`,
      });
      yield* profile.writeJson(SESSION_ID, "messages", "read.json", { "msg-1": true });
      yield* profile.writeTranscript(SESSION_ID, [
        tStep(1, "SYSTEM_MESSAGE", "priority=MESSAGE_PRIORITY_HIGH task-1"),
      ]);
      yield* agy.send(u.cmdDone(cmd1, "ok larastan"));

      yield* TestClock.adjust("500 millis");
      yield* profile.writeJson(SESSION_ID, "messages", "msg-2.json", {
        id: "msg-2",
        priority: "MESSAGE_PRIORITY_HIGH",
        sender: `${SESSION_ID}/task-2`,
      });
      yield* agy.send(u.cmdDone(cmd2, "34 passed"));
      assert.equal((yield* Queue.takeAll(agy.scheduledFinalizes)).at(-1), "2 minutes");

      yield* TestClock.adjust("8 seconds");
      yield* agy.send(u.msg("gates passed; waiting for tests."));
      assert.equal((yield* Queue.takeAll(agy.scheduledFinalizes)).at(-1), "2 minutes");
      yield* profile.writeJson(SESSION_ID, "messages", "read.json", {
        "msg-1": true,
        "msg-2": true,
      });
      const stepsBeforeReply2 = [
        tStep(1, "SYSTEM_MESSAGE", "priority=MESSAGE_PRIORITY_HIGH task-1"),
        tStep(2, "PLANNER_RESPONSE", "gates passed; waiting for tests."),
        tStep(3, "SYSTEM_MESSAGE", "priority=MESSAGE_PRIORITY_HIGH task-2"),
      ];
      yield* profile.writeTranscript(SESSION_ID, stepsBeforeReply2);
      yield* agy.send(AGY_USAGE);
      assert.equal(yield* Queue.take(agy.scheduledFinalizes), "3000 millis");
      yield* TestClock.adjust("3 seconds");
      assert.equal(yield* Queue.take(agy.scheduledFinalizes), "2 minutes");

      yield* TestClock.adjust("6 seconds");
      yield* agy.send(u.msg("All 34 tests passed."));
      assert.equal((yield* Queue.takeAll(agy.scheduledFinalizes)).at(-1), "2 minutes");
      yield* profile.writeTranscript(SESSION_ID, [
        ...stepsBeforeReply2,
        tStep(4, "PLANNER_RESPONSE", "All 34 tests passed."),
      ]);
      yield* agy.send(AGY_USAGE);
      assert.equal(yield* Queue.take(agy.scheduledFinalizes), "3000 millis");
      yield* TestClock.adjust("3 seconds");

      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.include(agy.harness.assistantText(turn), "All 34 tests passed.");
      assert.lengthOf(agy.offers, 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("ends the run when t3_background_wait releases a running command", () =>
    Effect.gen(function* () {
      const agy = yield* openRunningCommand({ WaitMsBeforeAsync: 10000 });
      const turn = yield* agy.thread.startTurn("chart");
      yield* agy.awaitPromptSettled();
      const original = agy.harness
        .turnItems(turn)
        .find((i) => i.nativeItemRef?.nativeId === agy.command.toolCallId);
      assert.isDefined(original);

      const taskIds = [`${SESSION_ID}/task-2`];
      assert.deepEqual(
        (yield* agy.harness.session.awaitBackgroundTasks!({
          providerThread: agy.thread.currentProviderThread(),
          taskIds,
          awaited: false,
        })).matched,
        taskIds,
      );
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.equal(agy.controller().cancels(), 0);
      assert.equal(
        agy.harness.turnItems(turn).find((i) => i.id === original!.id)?.status,
        "running",
      );

      yield* agy.send(u.cmdDone(agy.command));
      const completed = yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) =>
          e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
          e.turnItem.status === "completed",
      );
      assert.equal(completed.turnItem.id, original!.id);
      assert.include(encodeJson(completed.turnItem), "Command exited with code 0.");
      assert.lengthOf(agy.offers, 1);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("steers a running prompt with the next one and leaves its work running", () =>
    Effect.gen(function* () {
      const agy = yield* openRunningCommand({}, { agentVersion: "1.5.11", holdsFirstPrompt: true });
      assert.isTrue(agy.harness.capabilities.turns.supportsActiveSteering);
      const turn = yield* agy.thread.startTurn("chart");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId,
      );
      yield* agy.send(
        u.tc("call_artist", "Run invoke_subagent", "other", "completed", {
          Role: "Artist",
          Prompt: "Paint the scooter",
        }),
      );
      yield* turn.steer("Use opus subagents from now on");
      assert.equal(agy.controller().cancels(), 0);
      assert.lengthOf(agy.prompts, 2);
      assert.deepEqual(agy.prompts[1]!.prompt, [
        { type: "text", text: "Use opus subagents from now on" },
      ]);
      assert.isTrue(yield* Deferred.isDone(agy.prompts[0]!.released!));
      yield* TestClock.adjust("10 seconds");

      yield* agy.send(u.cmdDone(agy.command));
      yield* agy.send(u.msg("Switching to opus subagents."));
      yield* agy.send(AGY_USAGE);
      yield* agy.releaseSteer;
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.include(agy.harness.assistantText(turn), "Switching to opus subagents.");
      assert.equal(
        agy.harness
          .turnItems(turn)
          .find((i) => i.nativeItemRef?.nativeId === agy.command.toolCallId)?.status,
        "completed",
      );
      const subStatuses = agy.harness.eventsOf("subagent.updated").map((e) => e.subagent.status);
      assert.notInclude(subStatuses, "interrupted");
      assert.equal(subStatuses.at(-1), "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #45844 coordinator wakes idle swarm worker and waits on board
  it.effect(
    "keeps a silent coordinator turn open while a woken swarm worker makes progress or runs a background command, and retires once that work ends",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-ag-swarm-wd-");
        const workerId = "11111111-1111-4000-8000-111111111111";
        yield* profile.writeMembers(workerId, "working", "worker");
        yield* profile.writeTranscript(workerId, [tStep(0, "PLANNER_RESPONSE", "Starting work")]);

        const agy = yield* openRunningCommand(
          {},
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.11",
            holdsFirstPrompt: true,
            initialToolCalls: [
              u.tc("call_post_message", "Post to swarm board", "other", "completed", {
                text: "@worker take the follow-up",
              }),
              u.tc("call_swarm_wait", "Wait for swarm board", "other", "completed", { since: 3 }),
            ],
          },
        );
        const turn = yield* agy.thread.startTurn("coordinate");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        const terminalFiber = yield* turn
          .awaitTerminal()
          .pipe(Effect.forkScoped({ startImmediately: true }));

        const steps = [tStep(0, "PLANNER_RESPONSE", "Starting work")];
        for (const content of ["Editing files", "Running verification"]) {
          steps.push(tStep(steps.length, "PLANNER_RESPONSE", content));
          yield* profile.writeTranscript(workerId, steps);
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(agy.inactivityChecks), "rearm");
          assert.isUndefined(terminalFiber.pollUnsafe());
        }

        const taskId = `${workerId}/task-4`;
        const rendering = [
          ...steps,
          tStep(3, "PLANNER_RESPONSE", undefined, {
            tool_calls: [
              { name: "run_command", args: { CommandLine: '"blender -b scene.blend"' } },
            ],
          }),
          {
            step_index: 4,
            type: "RUN_COMMAND",
            status: "RUNNING",
            created_at: "2026-12-06T05:13:40Z",
            content: `Tool is running as a background task with task id: ${taskId}`,
          },
          tStep(5, "PLANNER_RESPONSE", undefined, {
            tool_calls: [{ name: "swarm_wait", args: { since: 4 } }],
          }),
        ];
        yield* profile.writeTranscript(workerId, rendering);
        yield* profile.writeMembers(workerId, "mentions", "worker");
        for (const _ of [15, 30]) {
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(agy.inactivityChecks), "rearm");
        }
        assert.isUndefined(terminalFiber.pollUnsafe());

        yield* profile.writeTranscript(workerId, [
          ...rendering,
          tStep(
            6,
            "SYSTEM_MESSAGE",
            `[Message] timestamp=2026-12-06T06:00:00Z sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" finished with result:`,
          ),
        ]);
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(agy.inactivityChecks), "retired");
        const failed = yield* Fiber.join(terminalFiber);
        assert.equal(failed.status, "failed");
        assert.include(failed.failure?.message ?? "", "15 minutes");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("steers a continuation run that keeps working after its wake", () =>
    Effect.gen(function* () {
      const agy = yield* openRunningCommand(
        { IsDaemon: true, WaitMsBeforeAsync: 500 },
        { agentVersion: "1.5.11", holdsFirstPrompt: false },
      );
      yield* agy.thread.turn("chart");
      yield* agy.send(u.cmdDone(agy.command));
      assert.lengthOf(agy.offers, 1);
      yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
      const cont = yield* agy.thread.startTurn("chart", agy.continuation);
      const followUp = {
        toolCallId: "call_build",
        kind: "execute",
        title: "vp run build",
      } as const;
      yield* agy.send({ sessionUpdate: "tool_call", ...followUp, status: "in_progress" });
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.nativeItemRef?.nativeId === followUp.toolCallId,
      );

      assert.isTrue(Exit.isSuccess(yield* cont.steer("Skip the build").pipe(Effect.exit)));
      assert.equal(agy.controller().cancels(), 0);
      assert.lengthOf(agy.prompts, 2);
      assert.deepEqual(agy.prompts[1]!.prompt, [{ type: "text", text: "Skip the build" }]);

      yield* agy.send({ sessionUpdate: "tool_call_update", ...followUp, status: "completed" });
      yield* TestClock.adjust("16 minutes");
      assert.equal((yield* cont.awaitTerminal()).status, "failed");
    }).pipe(Effect.provide(layerSession)),
  );

  describe("deferred mid-turn prompt steers", () => {
    const openSteerHarness = (hasPendingReply?: () => Effect.Effect<boolean>) =>
      openRunningCommand(
        {},
        {
          agentVersion: "1.5.11",
          holdsFirstPrompt: true,
          initialToolCalls: [],
          skipInitialReply: true,
          skipInitialUsage: true,
          ...(hasPendingReply ? { hasPendingReply } : {}),
        },
      );
    const steerEvents = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
      events.flatMap((e) =>
        e.type === "steer.updated"
          ? [[e.messageId, e.status, e.atPromptStart ?? false] as const]
          : [],
      );
    const finalAssistantTexts = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
      events.flatMap((e) =>
        e.type === "turn_item.updated" &&
        e.turnItem.type === "assistant_message" &&
        e.turnItem.phase === "final_answer"
          ? [e.turnItem.text]
          : [],
      );

    const layerIngest = (() => {
      const database = SqlitePersistence.layerMemory;
      const stores = Layer.merge(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
      ).pipe(Layer.provide(database));
      const eventSink = EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database)));
      const git = GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "agy-steer-ingest-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const instances = ProviderInstanceRegistry.layerEmpty;
      return Layer.mergeAll(
        database,
        stores,
        eventSink,
        ThreadCommandExecutor.layer,
        git,
        instances,
        ProviderEventIngestor.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              instances,
              stores,
              eventSink,
              IdAllocator.layer,
              ThreadCommandExecutor.layer,
            ).pipe(Layer.provideMerge(git)),
          ),
        ),
      ).pipe(Layer.provideMerge(layerSession));
    })();

    it.effect(
      "orders a mid-reasoning steer after the first final reply in persisted projections",
      () =>
        Effect.gen(function* () {
          const agy = yield* openSteerHarness();
          const steerId = MessageId.make("message-antigravity-mid-reasoning-steer");
          const turn = yield* agy.thread.startTurn("prompt 1");
          yield* agy.send(u.thought("Reasoning about prompt 1."));
          yield* agy.harness.awaitEventOf(
            "turn_item.updated",
            (e) => e.turnItem.type === "reasoning",
          );
          const beforeSteerCount = agy.harness.events().length;
          const providerTurnId = (yield* turn.awaitStarted()).id;

          yield* turn.steer("Also check the second case", { messageId: steerId });
          const firstAnswer = "I'll fix this in the next release. For now, restart the server.";
          const secondAnswer =
            "The second case also looks good after checking the handler, projection store, and ordering invariants across both replies in detail.";
          yield* agy.send(u.msg(firstAnswer));
          yield* agy.send(AGY_USAGE);
          yield* agy.send(u.thought("Checking the second case."));
          yield* agy.send(u.msg(secondAnswer));
          yield* agy.send(AGY_USAGE);
          yield* agy.releaseSteer;
          yield* turn.awaitTerminal();

          const allEvents = agy.harness.events();
          const beforeSteer = allEvents.slice(0, beforeSteerCount);
          const afterSteer = allEvents.slice(beforeSteerCount);
          assert.deepEqual(steerEvents(afterSteer), [
            [steerId, "pending", false],
            [steerId, "completed", true],
          ]);

          const now = yield* DateTime.now;
          const eventSink = yield* EventSink.EventSinkV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const providerSessionId = agy.harness.session.providerSession.id;
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: agy.threadId }),
                type: "thread.created",
                threadId: agy.threadId,
                occurredAt: now,
                payload: {
                  ...agy.thread.appThread,
                  projectId: ProjectId.make("project-antigravity-wake"),
                  worktreePath: null,
                  branchPullRequest: null,
                  activeOrderKey: null,
                },
              },
            ],
          });
          const ingest = (event: ProviderAdapter.ProviderAdapterEvent) =>
            ingestor.ingestNormalized({
              providerSessionId,
              providerInstanceId: agy.instanceId,
              threadId: agy.threadId,
              event,
            });
          for (const event of beforeSteer) yield* ingest(event);
          const steerItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.userTurnItem({ messageId: steerId }),
            threadId: agy.threadId,
            runId: turn.runId,
            nodeId: null,
            providerThreadId: turn.providerThread.id,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            createdBy: "user",
            creationSource: "web",
            messageId: steerId,
            inputIntent: "steer",
            text: "Also check the second case",
            attachments: [],
          };
          yield* ingest({
            type: "turn_item.updated",
            driver: ProviderDriverKind.make("antigravity"),
            turnItem: steerItem,
          });
          for (const event of afterSteer) yield* ingest(event);

          const items = [
            ...(yield* projectionStore.getThreadSnapshot(agy.threadId)).projection.turnItems,
          ].sort((a, b) => a.ordinal - b.ordinal);
          const firstReplyItem = items.find(
            (i) => i.type === "assistant_message" && i.text === firstAnswer,
          );
          const persistedSteer = items.find(
            (i) => i.type === "user_message" && i.messageId === steerId,
          );
          const secondReplyItem = items.find(
            (i) => i.type === "assistant_message" && i.text === secondAnswer,
          );
          assert.isDefined(firstReplyItem);
          assert.isDefined(persistedSteer);
          assert.isDefined(secondReplyItem);
          assert.equal(
            firstReplyItem?.type === "assistant_message" && firstReplyItem.phase,
            "final_answer",
          );
          assert.equal(persistedSteer?.status, "completed");
          assert.isBelow(firstReplyItem!.ordinal, persistedSteer!.ordinal);
          assert.isBelow(persistedSteer!.ordinal, secondReplyItem!.ordinal);
        }).pipe(Effect.provide(layerIngest)),
    );

    it.effect("keeps the answer to a steer final when the wakeup runs a tool before replying", () =>
      Effect.gen(function* () {
        const agy = yield* openSteerHarness();
        const turn = yield* agy.thread.startTurn("prompt 1");
        yield* agy.send(u.msg("I'll report when the job finishes."));
        yield* agy.send(AGY_USAGE);
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );

        yield* turn.steer("Which config does the job read?", {
          messageId: MessageId.make("steer-1"),
        });
        const steerAnswer = "It reads config/prod.yaml, falling back to config/default.yaml.";
        yield* agy.send(u.msg(steerAnswer));
        yield* agy.send(AGY_USAGE);
        // A background subagent's approved tool call must not reopen the finished reply.
        yield* agy.controller().requestPermission({
          sessionId: SESSION_ID,
          toolCall: {
            toolCallId: "11111111-1111-4111-8111-111111111111:call_read",
            kind: "read",
            title: "Read config.yaml",
            status: "pending",
          },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        });
        const secondSteerId = MessageId.make("steer-2");
        yield* turn.steer("And which port does it use?", { messageId: secondSteerId });
        const secondSteerAnswer = "It listens on port 8080.";
        yield* agy.send(u.msg(secondSteerAnswer));
        yield* agy.send(AGY_USAGE);
        yield* agy.send(u.thought("The job finished; checking its log."));
        yield* agy.send(
          u.tc(
            "call_log_tail",
            "tail -n 20 job.log",
            "execute",
            "completed",
            { CommandLine: "tail -n 20 job.log" },
            { output: "done", exit_code: 0 },
          ),
        );
        yield* agy.send(u.msg("The job finished cleanly."));
        yield* agy.send(AGY_USAGE);
        yield* agy.releaseSteer;
        yield* turn.awaitTerminal();

        const finals = finalAssistantTexts(agy.harness.events());
        assert.include(finals, steerAnswer);
        assert.include(finals, secondSteerAnswer);
        assert.deepStrictEqual(
          steerEvents(agy.harness.events()).filter(([id]) => id === secondSteerId),
          [],
        );
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("keeps a long reply final when a background wakeup runs tools before replying", () =>
      Effect.gen(function* () {
        const encode = {
          toolCallId: "call_encode",
          kind: "execute",
          title: "node encode.mjs",
          rawInput: { CommandLine: "node encode.mjs" },
        } as const;
        const check = (id: string, command: string) =>
          u.tc(
            id,
            command,
            "execute",
            "completed",
            { CommandLine: command },
            { output: "ok", exit_code: 0 },
          );
        const narration = `The log has the encode's result. ${"Reading it and its size tells whether every frame was written. ".repeat(3)}`;
        const analysis = `## Codec tradeoffs\n\n${"AV1 keeps screen text sharp at the lowest bitrate. ".repeat(12)}`;
        const agy = yield* openRunningCommand(
          {},
          {
            skipInitialReply: true,
            skipInitialUsage: true,
            initialToolCalls: [
              { sessionUpdate: "tool_call", ...encode, status: "in_progress" },
              u.msg(analysis),
              AGY_USAGE,
              // agy reports a model step's usage before that step's tool calls.
              AGY_USAGE,
              check("call_ls", "ls -la"),
              check("call_ps", "ps -ef"),
              u.msg("The encode is still running."),
              AGY_USAGE,
              u.cmdDone(encode, "done"),
              u.msg(narration),
              AGY_USAGE,
              check("call_cat", "cat encode.log"),
              check("call_stat", "stat encode.log"),
              u.msg("The encode finished with no errors."),
              AGY_USAGE,
            ],
          },
        );
        const turn = yield* agy.thread.startTurn("Encode in the background and compare codecs");
        yield* turn.awaitTerminal();

        const finals = finalAssistantTexts(agy.harness.events());
        assert.include(finals, analysis);
        assert.notInclude(finals, narration);
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("marks a steer read at the next model step when no assistant text preceded it", () =>
      Effect.gen(function* () {
        const agy = yield* openSteerHarness();
        const steerId = MessageId.make("message-antigravity-tool-only-steer");
        const stepTool = (id: string, status: "in_progress" | "completed") =>
          status === "in_progress"
            ? u.tc(id, `run ${id}`, "execute", status, { CommandLine: `run ${id}` })
            : u.tcu(id, status);
        const turn = yield* agy.thread.startTurn("prompt 1");
        yield* agy.send(stepTool("call_step_1", "in_progress"));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type !== "user_message",
        );

        yield* turn.steer("Also run the integration suite", { messageId: steerId });
        yield* agy.send(stepTool("call_step_1", "completed"));
        yield* agy.send(AGY_USAGE);
        yield* agy.send(stepTool("call_step_2", "in_progress"));
        yield* agy.send(stepTool("call_step_2", "completed"));
        yield* agy.send(AGY_USAGE);
        yield* agy.send(u.thought("Checking the integration suite output."));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "reasoning",
        );
        assert.deepEqual(
          steerEvents(agy.harness.events()).filter(([id]) => id === steerId),
          [
            [steerId, "pending", false],
            [steerId, "completed", true],
          ],
        );
        yield* agy.releaseSteer;
        yield* turn.awaitTerminal();
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each([
      { label: "settles an absorbed steer in place", stop: false },
      {
        label:
          "leaves a deferred steer pending on Stop so orchestration reports delivery unconfirmed",
        stop: true,
      },
    ])("$label", ({ stop }) =>
      Effect.gen(function* () {
        const agy = yield* openSteerHarness(stop ? undefined : () => Effect.succeed(false));
        const steerId = MessageId.make(`message-antigravity-${stop ? "stop" : "settle"}-steer`);
        const turn = yield* agy.thread.startTurn("prompt 1");
        yield* agy.send(u.thought("Thinking."));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "reasoning",
        );
        yield* turn.steer(stop ? "Stop before reading this" : "Keep it brief", {
          messageId: steerId,
        });
        if (stop) {
          const stopFiber = yield* turn
            .interrupt({ requestRuntimeRestart: true })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* agy.releaseSteer;
          yield* Fiber.join(stopFiber);
        } else {
          yield* agy.send(u.msg("First answer."));
          yield* agy.send(AGY_USAGE);
          yield* agy.releaseSteer;
        }
        yield* turn.awaitTerminal();
        assert.deepEqual(
          steerEvents(agy.harness.events()),
          stop
            ? [[steerId, "pending", false]]
            : [
                [steerId, "pending", false],
                [steerId, "completed", false],
              ],
        );
      }).pipe(Effect.provide(layerSession)),
    );

    // regression: #51206 agy left the steer's session/prompt open after its final reply
    it.effect("completes a steered turn whose steer prompt stays open", () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-ag-open-steer-");
        yield* profile.appendStep(14, 3, "prompt 1");
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.11",
            holdsFirstPrompt: true,
            skipInitialReply: true,
            skipInitialUsage: true,
            hasPendingReply: () => Effect.succeed(false),
          },
        );
        const steerId = MessageId.make("message-antigravity-open-steer");
        const turn = yield* agy.thread.startTurn("prompt 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId,
        );
        yield* turn.steer("Keep it brief", { messageId: steerId });
        yield* profile.appendStep(14, 3, "Keep it brief");
        yield* profile.appendStep(15, 3, "Brief answer.");
        yield* agy.send(u.msg("Brief answer."));
        yield* agy.send(AGY_USAGE);
        const terminal = yield* turn.awaitTerminal().pipe(Effect.forkScoped);
        yield* TestClock.adjust("10 seconds");
        assert.equal((yield* Fiber.join(terminal)).status, "completed");
        assert.deepEqual(steerEvents(agy.harness.events()), [
          [steerId, "pending", false],
          [steerId, "completed", false],
        ]);
      }).pipe(Effect.provide(layerSession)),
    );
  });

  it.effect.each([
    { reports: "after the prompt ends", duringPrompt: false },
    { reports: "while the prompt runs", duringPrompt: true },
  ])("keeps a detached subagent running until it reports $reports", ({ duringPrompt }) =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-ag-kids-");
      yield* profile.seedSubagent("child-1");
      const report = profile.writeJson(SESSION_ID, "messages", "report.json", {
        sender: "child-1",
      });
      if (duringPrompt) yield* report;

      const agy = yield* openRunningCommand(
        {},
        { profileDirectory: profile.dir, detachedChild: true },
      );
      const turn = yield* agy.thread.startTurn("research");
      yield* agy.awaitPromptSettled();
      assert.equal(agy.harness.subagents().at(-1)?.status, duringPrompt ? "idle" : "running");
      if (!duringPrompt) {
        yield* TestClock.adjust("10 minutes");
        yield* report;
        yield* agy.send(u.msg("The researcher found it."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
      }
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.equal(agy.harness.subagents().at(-1)?.status, "idle");
      assert.equal(
        agy.harness.assistantText(turn).includes("The researcher found it."),
        !duringPrompt,
      );
      assert.lengthOf(agy.offers, 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "projects Antigravity subagent transcript thinking, typed tools, and assistant reply live and keeps them when Idle",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-ag-sub-live-");
        yield* profile.seedSubagent("child-1", {
          role: "Codebase Researcher",
          content: "Read README.md",
        });
        const baseSteps = [
          tStep(0, "SYSTEM_MESSAGE", "Read README.md"),
          tStep(1, "PLANNER_RESPONSE", undefined, {
            model: "gemini-4-neon-high",
            thinking: "Checking README.md and applying the fix.",
            tool_calls: [
              { name: "read_file", args: { Path: '"/project/README.md"' } },
              {
                name: "edit_file",
                args: { Path: '"/project/README.md"', Target: '"old"', Replacement: '"new"' },
              },
              {
                name: "run_command",
                args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' },
              },
            ],
          }),
          tStep(2, "GENERIC", "Created At: 2026-11-26T02:00:00+01:00\n1: old line"),
          tStep(3, "GENERIC", "Updated README.md"),
        ];
        yield* profile.writeTranscript("child-1", baseSteps);

        const agy = yield* openRunningCommand(
          {},
          { profileDirectory: profile.dir, detachedChild: true },
        );
        const turn = yield* agy.thread.startTurn("research");
        yield* agy.awaitPromptSettled();
        const childThreadId = agy.harness.eventsOf("app_thread.created")[0]?.appThread.id;
        assert.isDefined(childThreadId);
        yield* TestClock.adjust("1 second");

        yield* profile.writeTranscript("child-1", [
          ...baseSteps,
          tStep(4, "GENERIC", "All tests passed."),
          tStep(5, "PLANNER_RESPONSE", "Updated README.md and verified all tests pass."),
        ]);
        yield* profile.writeJson(SESSION_ID, "messages", "report.json", { sender: "child-1" });
        yield* agy.send(u.msg("The researcher finished."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
        yield* turn.awaitTerminal();

        const childItems = agy.harness
          .turnItems()
          .filter((i) => i.threadId === childThreadId)
          .toSorted((a, b) => a.ordinal - b.ordinal);
        assert.deepEqual(
          childItems.map((i) => i.type),
          [
            "user_message",
            "reasoning",
            "dynamic_tool",
            "file_change",
            "command_execution",
            "assistant_message",
          ],
        );
        assert.equal(
          childItems[1]?.type === "reasoning" ? childItems[1].text : null,
          "Checking README.md and applying the fix.",
        );
        assert.deepEqual(
          childItems[2]?.type === "dynamic_tool"
            ? [childItems[2].toolName, childItems[2].output]
            : null,
          ["Read", "1: old line"],
        );
        assert.equal(
          childItems[3]?.type === "file_change" ? childItems[3].fileName : null,
          "/project/README.md",
        );
        assert.include(
          childItems[3]?.type === "file_change" ? (childItems[3].diffStr ?? "") : "",
          "-old",
        );
        assert.include(
          childItems[3]?.type === "file_change" ? (childItems[3].diffStr ?? "") : "",
          "+new",
        );
        assert.deepEqual(
          childItems[4]?.type === "command_execution"
            ? [childItems[4].input, childItems[4].output, childItems[4].status]
            : null,
          ["pnpm test", "All tests passed.", "completed"],
        );
        assert.equal(
          childItems[5]?.type === "assistant_message" ? childItems[5].text : null,
          "Updated README.md and verified all tests pass.",
        );

        const lastSub = agy.harness.subagents().at(-1);
        assert.equal(lastSub?.status, "idle");
        assert.equal(lastSub?.result, "Updated README.md and verified all tests pass.");
        assert.equal(lastSub?.model, "gemini-4-neon-high");
        assert.deepEqual(lastSub?.modelSelection, {
          instanceId: ProviderInstanceId.make("antigravity-test"),
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "high" }],
        });
        assert.isTrue(
          agy.harness
            .eventsOf("subagent.updated")
            .some(
              (e) => e.subagent.status === "running" && e.subagent.model === "gemini-4-neon-high",
            ),
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "captures a subagent's closing assistant reply written shortly after send_message marks it Idle",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-ag-sub-trail-");
        yield* profile.seedSubagent("child-1", {
          role: "Rich Format Tester",
          content: "Format a markdown summary",
        });
        const preReplySteps = [
          tStep(0, "SYSTEM_MESSAGE", "Format a markdown summary"),
          tStep(1, "PLANNER_RESPONSE", undefined, {
            tool_calls: [{ name: "send_message", args: { Message: '"Done!"' } }],
          }),
          tStep(2, "GENERIC", "Message sent."),
        ];
        yield* profile.writeTranscript("child-1", preReplySteps);
        yield* profile.writeJson(SESSION_ID, "messages", "report.json", { sender: "child-1" });

        const agy = yield* openRunningCommand(
          {},
          { profileDirectory: profile.dir, detachedChild: true },
        );
        const runKeepsIngesting = agy.harness.session.hasPendingBackgroundWorkForThread!(
          agy.thread.currentProviderThread(),
        );
        yield* agy.thread.startTurn("format");
        yield* agy.awaitPromptSettled();
        const childThreadId = agy.harness.eventsOf("app_thread.created")[0]?.appThread.id;
        assert.isDefined(childThreadId);
        assert.equal(agy.harness.subagents().at(-1)?.status, "idle");
        assert.isTrue(yield* runKeepsIngesting);

        yield* profile.writeTranscript("child-1", [
          ...preReplySteps,
          tStep(
            3,
            "PLANNER_RESPONSE",
            "## Summary\n\n| Check | Status |\n| --- | --- |\n| Diff | Passed |",
          ),
        ]);
        yield* TestClock.adjust("2 seconds");
        const assistant = yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.threadId === childThreadId && e.turnItem.type === "assistant_message",
        );
        assert.equal(
          assistant.turnItem.type === "assistant_message" ? assistant.turnItem.text : null,
          "## Summary\n\n| Check | Status |\n| --- | --- |\n| Diff | Passed |",
        );
        yield* TestClock.adjust("5 seconds");
        assert.isFalse(yield* runKeepsIngesting);
      }).pipe(Effect.provide(layerSession)),
  );

  const swarmAddTool = (
    id: string,
    name: string,
    brief: string,
    status: "in_progress" | "completed" = "completed",
    conversationId?: string,
  ) =>
    u.tc(
      id,
      "Run swarm",
      "other",
      status,
      { action: "add", name, brief },
      conversationId ? { conversation_id: conversationId, name } : undefined,
    );

  const openSwarmAuthor = Effect.fn("openSwarmAuthor")(function* (
    prefix: string,
    brief: string,
    wakeMode: "working" | "mentions",
  ) {
    const profile = yield* makeAgyProfile(prefix);
    const roundOneSteps = [
      tStep(0, "SYSTEM_MESSAGE", brief),
      tStep(1, "PLANNER_RESPONSE", "Round 1 completed."),
    ];
    yield* profile.seedSwarmWorker("worker-1", brief, wakeMode, roundOneSteps);
    const agy = yield* openRunningCommand(
      {},
      {
        profileDirectory: profile.dir,
        initialToolCalls: [
          swarmAddTool("call_swarm_author", "author", brief, "completed", "worker-1"),
        ],
      },
    );
    const authorFinal = () =>
      agy.harness.subagents().find((s) => s.nativeTaskRef?.nativeId === "call_swarm_author");
    return { profile, roundOneSteps, agy, authorFinal };
  });

  it.effect(
    "reactivates a parked swarm worker in a later turn, streams new transcript items without duplication, and settles back to idle",
    () =>
      Effect.gen(function* () {
        const { profile, roundOneSteps, agy, authorFinal } = yield* openSwarmAuthor(
          "t3-ag-swarm-re-",
          "Fix bug 1",
          "working",
        );
        const turn1 = yield* agy.thread.startTurn("round 1");
        yield* agy.awaitPromptSettled();
        const childThreadId = agy.harness.eventsOf("app_thread.created")[0]?.appThread.id;
        assert.isDefined(childThreadId);

        yield* profile.writeJson(SESSION_ID, "messages", "board-1.json", {
          sender: "worker-1",
          content: "[swarm] new board message #1",
        });
        yield* profile.writeMembers("worker-1", "mentions");
        yield* agy.send(u.msg("Round 1 summary."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
        yield* turn1.awaitTerminal();
        assert.equal(agy.harness.subagents().at(-1)?.status, "idle");
        const idleStartedAt = agy.harness.subagents().at(-1)?.startedAt;

        const afterTurn1 = agy.harness.events().length;
        const turn2 = yield* agy.thread.startTurn("round 2");
        yield* profile.writeTranscript("worker-1", [
          ...roundOneSteps,
          tStep(
            2,
            "SYSTEM_MESSAGE",
            "<SYSTEM_MESSAGE>\n[Message] sender=mock-session-1 content=@author please run round 2\n</SYSTEM_MESSAGE>",
          ),
          tStep(3, "PLANNER_RESPONSE", "Round 2 verified."),
        ]);
        yield* profile.writeMembers("worker-1", "working");
        yield* agy.send(
          u.tc("call_post_round2", "Run post_message", "other", "completed", {
            text: "@author please run round 2",
          }),
        );
        yield* agy.send(u.msg("Waiting on @author for round 2."));
        yield* agy.harness.awaitEventOf("message.updated", (e) =>
          e.message.text.includes("Waiting on @author for round 2."),
        );
        const reactivated = agy.harness.eventsOf("subagent.updated").at(-1)?.subagent;
        assert.deepEqual([reactivated?.status, reactivated?.runId], ["running", turn2.runId]);
        assert.notDeepEqual(reactivated?.startedAt, idleStartedAt);

        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.threadId === childThreadId &&
            e.turnItem.type === "assistant_message" &&
            e.turnItem.text === "Round 2 verified.",
        );
        assert.isEmpty(
          agy.harness
            .events()
            .slice(afterTurn1)
            .filter(
              (e) =>
                e.type === "turn_item.updated" &&
                e.turnItem.threadId === childThreadId &&
                e.turnItem.type === "assistant_message" &&
                e.turnItem.text === "Round 1 completed.",
            ),
        );

        // In-flight sibling `swarm add` survives mid-turn coordination without idling.
        yield* agy.send(
          swarmAddTool("call_swarm_helper", "helper", "Assist round 2", "in_progress"),
        );
        yield* agy.send(
          u.tc("call_post_midturn", "Run post_message", "other", "completed", {
            text: "Status update while @helper spawns",
          }),
        );
        yield* agy.send(
          u.tcu("call_swarm_helper", "completed", {
            rawOutput: { conversation_id: "worker-2", name: "helper" },
          }),
        );
        yield* agy.send(u.msg("Helper spawned."));
        yield* agy.harness.awaitEventOf("message.updated", (e) =>
          e.message.text.includes("Helper spawned."),
        );
        const helperUpdates = agy.harness
          .eventsOf("subagent.updated")
          .filter((e) => e.subagent.nativeTaskRef?.nativeId === "call_swarm_helper")
          .map((e) => e.subagent);
        assert.isAbove(helperUpdates.length, 0);
        assert.isFalse(helperUpdates.some((s) => s.status === "idle"));
        assert.isString(helperUpdates.at(-1)?.providerThreadId);

        yield* profile.writeMembers("worker-1", "mentions");
        yield* agy.send(u.msg("Round 2 summary."));
        yield* agy.send(AGY_USAGE);
        yield* agy.releaseSteer;
        yield* TestClock.adjust("3 seconds");
        yield* turn2.awaitTerminal();
        assert.deepEqual(
          [authorFinal()?.status, authorFinal()?.result],
          ["idle", "Round 2 verified."],
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "adopts a parked worker, retries a cancelled wake and clears Waiting on a quiet kill",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile();
        const first = [tStep(0, "SYSTEM_MESSAGE", "Write"), tStep(1, "PLANNER_RESPONSE", "First.")];
        yield* profile.seedSwarmWorker("worker-1", "Write", "mentions", first);
        // This session never saw the launch. Its post finishes before the worker wakes.
        const agy = yield* openRunningCommand(
          {},
          {
            profileDirectory: profile.dir,
            initialToolCalls: [
              u.tc("call_post", "Run post_message", "other", "completed", {
                text: "@author continue",
              }),
            ],
          },
        );
        const turn = yield* agy.thread.startTurn("post");
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        const parked = agy.harness.subagents().at(-1);
        assert.deepInclude(parked, { status: "idle", parked: true });
        assert.isString(parked?.childThreadId);
        assert.isFalse(yield* agy.harness.session.hasPendingBackgroundWork!);

        const second = [...first, tStep(2, "PLANNER_RESPONSE", "Second.")];
        yield* profile.writeTranscript("worker-1", second);
        yield* profile.writeMembers("worker-1", "working");
        yield* agy.pollParkedSubagents;
        yield* Queue.take(agy.offered);
        assert.lengthOf(agy.offers, 1);
        assert.isTrue(Option.isSome(yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void)));
        yield* agy.offers[0]!.onRunEndedWithoutStarting!();
        yield* agy.pollParkedSubagents;
        yield* Queue.take(agy.offered);
        assert.lengthOf(agy.offers, 2);
        assert.isTrue(Option.isSome(yield* agy.offers[1]!.dispatchIfCurrent!(Effect.void)));
        const wake = yield* agy.thread.startTurn("wake", agy.continuation);
        const revived = yield* agy.harness.awaitEventOf(
          "subagent.updated",
          (e) => e.subagent.runId === wake.runId && e.subagent.status === "running",
        );
        assert.equal(revived.subagent.childThreadId, parked?.childThreadId);
        assert.notProperty(revived.subagent, "parked");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.threadId === parked?.childThreadId &&
            e.turnItem.type === "assistant_message" &&
            e.turnItem.text === "Second.",
        );
        yield* Queue.clear(agy.scheduledFinalizes);
        yield* profile.writeMembers("worker-1", "mentions");
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(agy.scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* wake.awaitTerminal()).status, "completed");
        assert.deepInclude(agy.harness.subagents().at(-1), { status: "idle", parked: true });
        const replies = agy.harness
          .eventsOf("turn_item.updated")
          .filter((e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "Second.");
        assert.deepEqual(
          [...new Set(replies.map((e) => e.turnItem.threadId))],
          [parked?.childThreadId],
        );
        assert.equal(new Set(replies.map((e) => e.turnItem.id)).size, 1);

        // The worker can reply and park again before its queued continuation starts.
        yield* profile.writeMembers("worker-1", "working");
        yield* agy.pollParkedSubagents;
        yield* Queue.take(agy.offered);
        assert.isTrue(Option.isSome(yield* agy.offers[2]!.dispatchIfCurrent!(Effect.void)));
        yield* profile.writeTranscript("worker-1", [
          ...second,
          tStep(3, "PLANNER_RESPONSE", "Third."),
        ]);
        yield* profile.writeMembers("worker-1", "mentions");
        // If the offer is cancelled now, the parked worker still needs a turn for its reply.
        yield* agy.offers[2]!.onRunEndedWithoutStarting!();
        yield* agy.pollParkedSubagents;
        yield* Queue.take(agy.offered);
        assert.isTrue(Option.isSome(yield* agy.offers[3]!.dispatchIfCurrent!(Effect.void)));
        const quick = yield* agy.thread.startTurn("quick", agy.continuation);
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* quick.awaitTerminal()).status, "completed");
        const third = agy.harness
          .eventsOf("turn_item.updated")
          .filter((e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "Third.");
        assert.deepEqual(
          third.map((e) => e.turnItem.threadId),
          [parked?.childThreadId],
        );

        assert.equal(agy.harness.subagents().at(-1)?.result, "Third.");
        yield* profile.writeJson(SESSION_ID, "swarm", "members.json", {
          members: { author: { conversation_id: "worker-1", role: "worker", killed: true } },
        });
        yield* agy.pollParkedSubagents;
        const killed = yield* agy.harness.awaitEventOf(
          "subagent.updated",
          (e) => e.sessionScoped === true && e.subagent.status === "idle" && !e.subagent.parked,
        );
        assert.equal(killed.subagent.childThreadId, parked?.childThreadId);
        assert.lengthOf(agy.offers, 4);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "releases a post-settle held turn when a reactivated swarm worker parks without another root update",
    () =>
      Effect.gen(function* () {
        const { profile, roundOneSteps, agy, authorFinal } = yield* openSwarmAuthor(
          "t3-ag-swarm-park-",
          "Initial task",
          "mentions",
        );
        const turn1 = yield* agy.thread.startTurn("round 1");
        yield* TestClock.adjust("3 seconds");
        yield* turn1.awaitTerminal();
        yield* Queue.clear(agy.scheduledFinalizes);
        yield* Queue.clear(agy.promptSettledWithBackgroundWork);

        const turn2 = yield* agy.thread.startTurn("round 2");
        yield* profile.writeTranscript("worker-1", [
          ...roundOneSteps,
          tStep(2, "PLANNER_RESPONSE", "Round 2 done after prompt settlement."),
        ]);
        yield* agy.send(
          u.tc("call_post_round2", "Run post_message", "other", "completed", {
            text: "@author continue after settle",
          }),
        );
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === "call_post_round2",
        );
        yield* profile.writeMembers("worker-1", "working");
        yield* TestClock.adjust("3 seconds");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.type === "assistant_message" &&
            e.turnItem.text === "Round 2 done after prompt settlement.",
        );
        yield* agy.send(u.msg("Waiting on @author after settle."));
        yield* agy.harness.awaitEventOf("message.updated", (e) =>
          e.message.text.includes("Waiting on @author after settle."),
        );
        yield* agy.send(AGY_USAGE);
        yield* agy.releaseSteer;
        yield* Queue.take(agy.promptSettledWithBackgroundWork);

        yield* profile.writeMembers("worker-1", "mentions");
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(agy.scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* turn2.awaitTerminal()).status, "completed");
        assert.deepEqual(
          [authorFinal()?.status, authorFinal()?.result],
          ["idle", "Round 2 done after prompt settlement."],
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "projects 3-level nested subagents with true parent-child lineage, live transcripts, outliving settlement, and send_message wake without duplicate registration",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-ag-nested-3lvl-");
        const l1Id = "27c93034-0d11-412b-8901-2dbbbf098c51";
        const l2Id = "219be879-07b1-49e5-ac06-82541c411748";
        const l3Id = "06f48d24-39bd-45b2-a3f4-b518b5b4866b";
        const seedNested = (
          parentId: string,
          childId: string,
          callId: string,
          role: string,
          prompt: string,
          timestamp: string,
        ) =>
          Effect.all([
            profile.writeJson(parentId, "subagents", `${childId}.json`, {
              conversationId: childId,
              subagentDescriptor: { typeName: "self", role },
              state: "SUBAGENT_STATE_ALIVE",
            }),
            profile.writeJson(childId, "messages", "launch.json", {
              id: "launch",
              sender: parentId,
              recipient: childId,
              timestamp,
              content: prompt,
              sourceMetadata: {
                tool: {
                  conversationId: parentId,
                  toolCall: {
                    id: callId,
                    name: "invoke_subagent",
                    argumentsJson: JSON.stringify({ Role: role, Prompt: prompt }),
                  },
                },
              },
            }),
          ]);

        yield* seedNested(
          SESSION_ID,
          l1Id,
          "call_research",
          "Lead Screenwriter A",
          "Draft scene outline and delegate direction.",
          "2026-12-28T07:00:00Z",
        );
        yield* seedNested(
          l1Id,
          l2Id,
          "call_l2_director",
          "Film Director",
          "Direct visual breakdown and delegate previs.",
          "2026-12-28T07:00:02Z",
        );
        yield* seedNested(
          l2Id,
          l3Id,
          "call_l3_previs",
          "3D Previs Producer",
          "Build 3D camera blocking.",
          "2026-12-28T07:00:04Z",
        );
        yield* profile.writeTranscript(l1Id, [
          tStep(0, "SYSTEM_MESSAGE", "Draft scene outline and delegate direction."),
          tStep(1, "PLANNER_RESPONSE", undefined, {
            model: "gemini-4-neon-high",
            thinking: "Launching Film Director.",
            tool_calls: [
              {
                name: "invoke_subagent",
                args: {
                  Role: '"Film Director"',
                  Prompt: '"Direct visual breakdown and delegate previs."',
                },
              },
            ],
          }),
          tStep(2, "GENERIC", "Subagent launched."),
          tStep(3, "PLANNER_RESPONSE", "Screenplay outline ready."),
        ]);
        yield* profile.writeTranscript(l2Id, [
          tStep(0, "SYSTEM_MESSAGE", "Direct visual breakdown and delegate previs."),
          tStep(1, "PLANNER_RESPONSE", undefined, {
            model: "gemini-4-neon-high",
            thinking: "Delegating to 3D Previs Producer.",
            tool_calls: [
              {
                name: "invoke_subagent",
                args: {
                  Role: '"3D Previs Producer"',
                  Prompt: '"Build 3D camera blocking."',
                },
              },
            ],
          }),
          tStep(2, "GENERIC", "Subagent launched."),
        ]);
        yield* profile.writeTranscript(l3Id, [
          tStep(0, "SYSTEM_MESSAGE", "Build 3D camera blocking."),
          tStep(1, "PLANNER_RESPONSE", undefined, {
            model: "gemini-4-neon-high",
            thinking: "Checking camera rig.",
            tool_calls: [{ name: "read_file", args: { Path: '"/project/rig.json"' } }],
          }),
          tStep(2, "GENERIC", '{"fov":35}'),
        ]);

        const agy = yield* openRunningCommand(
          {},
          {
            profileDirectory: profile.dir,
            detachedChild: true,
            onFollowUpPrompt: ({ send }) =>
              Effect.gen(function* () {
                yield* send(
                  u.tc("call_wake_l2", "Run send_message", "other", "completed", {
                    Recipient: l2Id,
                    Message: "Revise shot 2 framing.",
                  }),
                );
                yield* send(u.msg("Sent revision request to Film Director."));
                yield* send(AGY_USAGE);
                return END_TURN;
              }),
          },
        );

        const turn1 = yield* agy.thread.startTurn("Kick off screenplay pipeline");
        yield* Queue.take(agy.promptSettledWithBackgroundWork);
        yield* TestClock.adjust("1 second");

        const createdThreads = agy.harness.eventsOf("app_thread.created").map((e) => e.appThread);
        const byTitle = (title: string) =>
          createdThreads.findLast((thread) => thread.title === title);
        const l1Thread = byTitle("Lead Screenwriter A") ?? byTitle("Researcher");
        const l2Thread = byTitle("Film Director");
        const l3Thread = byTitle("3D Previs Producer");
        assert.isDefined(l1Thread);
        assert.isDefined(l2Thread);
        assert.isDefined(l3Thread);

        // True direct parent-child lineage across all 3 levels.
        assert.equal(l1Thread!.lineage.parentThreadId, agy.threadId);
        assert.equal(l1Thread!.lineage.rootThreadId, agy.threadId);
        assert.equal(l2Thread!.lineage.parentThreadId, l1Thread!.id);
        assert.equal(l2Thread!.lineage.rootThreadId, agy.threadId);
        assert.equal(l3Thread!.lineage.parentThreadId, l2Thread!.id);
        assert.equal(l3Thread!.lineage.rootThreadId, agy.threadId);

        const latestSubagentFor = (childThreadId: ThreadId) =>
          agy.harness
            .eventsOf("subagent.updated")
            .findLast((e) => e.subagent.childThreadId === childThreadId)?.subagent;
        const l1Sub = latestSubagentFor(l1Thread!.id);
        const l2Sub = latestSubagentFor(l2Thread!.id);
        const l3Sub = latestSubagentFor(l3Thread!.id);
        assert.equal(l1Sub?.threadId, agy.threadId);
        assert.equal(l2Sub?.threadId, l1Thread!.id);
        assert.equal(l2Sub?.runId, null);
        assert.equal(l3Sub?.threadId, l2Thread!.id);
        assert.equal(l3Sub?.runId, null);

        // Nested subagent parentNodeId points to its direct parent's root_turn node.
        const rootNodeOf = (threadId: ThreadId) =>
          agy.harness
            .eventsOf("node.updated")
            .find((e) => e.node.threadId === threadId && e.node.kind === "root_turn")?.node.id;
        assert.equal(l2Sub?.parentNodeId, rootNodeOf(l1Thread!.id));
        assert.equal(l3Sub?.parentNodeId, rootNodeOf(l2Thread!.id));

        // L1 and L2 timelines project subagent cards instead of raw invoke_subagent dynamic_tools.
        const l1Items = agy.harness.turnItems().filter((i) => i.threadId === l1Thread!.id);
        const l2Items = agy.harness.turnItems().filter((i) => i.threadId === l2Thread!.id);
        const l3Items = agy.harness.turnItems().filter((i) => i.threadId === l3Thread!.id);
        assert.isTrue(
          l1Items.some((i) => i.type === "subagent" && i.childThreadId === l2Thread!.id),
        );
        assert.isFalse(
          l1Items.some((i) => i.type === "dynamic_tool" && i.toolName === "invoke_subagent"),
        );
        assert.isTrue(
          l2Items.some((i) => i.type === "subagent" && i.childThreadId === l3Thread!.id),
        );
        assert.isFalse(
          l2Items.some((i) => i.type === "dynamic_tool" && i.toolName === "invoke_subagent"),
        );
        assert.isTrue(l3Items.some((i) => i.type === "dynamic_tool" && i.toolName === "Read"));

        // L1 and L2 report interim updates while L3 is still working: none of L1/L2/L3 may settle yet.
        yield* profile.writeJson(SESSION_ID, "messages", "l1-interim.json", {
          id: "l1-interim",
          sender: l1Id,
          recipient: SESSION_ID,
          timestamp: "2026-12-28T07:01:00Z",
          content: "Interim status from L1",
        });
        yield* profile.writeJson(l1Id, "messages", "l2-interim.json", {
          id: "l2-interim",
          sender: l2Id,
          recipient: l1Id,
          timestamp: "2026-12-28T07:01:05Z",
          content: "Interim status from L2",
        });
        yield* TestClock.adjust("5 seconds");
        assert.equal(latestSubagentFor(l1Thread!.id)?.status, "running");
        assert.equal(latestSubagentFor(l2Thread!.id)?.status, "running");
        assert.equal(latestSubagentFor(l3Thread!.id)?.status, "running");

        // L3 finishes -> L3 settles to idle; L1 and L2 also settle because their interim reports are now final.
        yield* profile.writeTranscript(l3Id, [
          tStep(0, "SYSTEM_MESSAGE", "Build 3D camera blocking."),
          tStep(1, "PLANNER_RESPONSE", undefined, {
            model: "gemini-4-neon-high",
            thinking: "Checking camera rig.",
            tool_calls: [{ name: "read_file", args: { Path: '"/project/rig.json"' } }],
          }),
          tStep(2, "GENERIC", '{"fov":35}'),
          tStep(3, "PLANNER_RESPONSE", "3D camera blocking complete."),
        ]);
        yield* Queue.clear(agy.scheduledFinalizes);
        yield* profile.writeJson(l2Id, "messages", "l3-done.json", {
          id: "l3-done",
          sender: l3Id,
          recipient: l2Id,
          timestamp: "2026-12-28T07:02:00Z",
          content: "3D camera blocking complete.",
        });
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(agy.scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");
        assert.equal(latestSubagentFor(l3Thread!.id)?.status, "idle");
        assert.equal(latestSubagentFor(l3Thread!.id)?.result, "3D camera blocking complete.");
        assert.equal(latestSubagentFor(l2Thread!.id)?.status, "idle");
        assert.equal(latestSubagentFor(l1Thread!.id)?.status, "idle");

        // Turn 2: Root wakes L2 via send_message -> L2 (and ancestor L1) wake to running on the
        // SAME childThreadId with zero duplicate registration and intact parent lineage.
        yield* Queue.clear(agy.scheduledFinalizes);
        yield* Queue.clear(agy.promptSettledWithBackgroundWork);
        yield* profile.writeJson(l2Id, "messages", "wake-l2.json", {
          id: "wake-l2",
          sender: SESSION_ID,
          recipient: l2Id,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-28T07:03:00Z",
          content: "Revise shot 2 framing.",
        });
        const turn2 = yield* agy.thread.startTurn("Revise shot 2");
        yield* Queue.take(agy.promptSettledWithBackgroundWork);
        const l2Woken = latestSubagentFor(l2Thread!.id);
        assert.equal(l2Woken?.status, "running");
        assert.equal(l2Woken?.threadId, l1Thread!.id);
        assert.equal(l2Woken?.runId, null);
        assert.equal(l2Woken?.parentNodeId, rootNodeOf(l1Thread!.id));
        assert.equal(latestSubagentFor(l1Thread!.id)?.status, "running");

        // L2 writes its Turn-2 reply and reports -> both settle; no duplicate child threads were created.
        yield* profile.writeTranscript(l2Id, [
          tStep(0, "SYSTEM_MESSAGE", "Direct visual breakdown and delegate previs."),
          tStep(1, "PLANNER_RESPONSE", undefined, {
            model: "gemini-4-neon-high",
            thinking: "Delegating to 3D Previs Producer.",
            tool_calls: [
              {
                name: "invoke_subagent",
                args: {
                  Role: '"3D Previs Producer"',
                  Prompt: '"Build 3D camera blocking."',
                },
              },
            ],
          }),
          tStep(2, "GENERIC", "Subagent launched."),
          tStep(
            3,
            "SYSTEM_MESSAGE",
            `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T07:03:00Z sender=${SESSION_ID} priority=MESSAGE_PRIORITY_HIGH content=Revise shot 2 framing.\n</SYSTEM_MESSAGE>`,
          ),
          tStep(4, "PLANNER_RESPONSE", "Updated shot 2 framing to 50mm lens."),
        ]);
        yield* profile.writeJson(l1Id, "messages", "l2-revised.json", {
          id: "l2-revised",
          sender: l2Id,
          recipient: l1Id,
          timestamp: "2026-12-28T07:04:00Z",
          content: "Updated shot 2 framing to 50mm lens.",
        });
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(agy.scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* turn2.awaitTerminal()).status, "completed");
        assert.equal(latestSubagentFor(l2Thread!.id)?.status, "idle");
        assert.equal(
          latestSubagentFor(l2Thread!.id)?.result,
          "Updated shot 2 framing to 50mm lens.",
        );
        assert.equal(latestSubagentFor(l1Thread!.id)?.status, "idle");
        // S6: waking only L2 preserves L1's own Turn 1 result instead of wiping it.
        assert.equal(latestSubagentFor(l1Thread!.id)?.result, "Screenplay outline ready.");

        const distinctChildThreads = new Set(
          agy.harness.eventsOf("app_thread.created").map((e) => e.appThread.id),
        );
        assert.equal(distinctChildThreads.size, 3);
        // S8: model discovery never re-emits a non-createOnly app_thread.created that could clobber titles.
        assert.lengthOf(
          agy.harness
            .eventsOf("app_thread.created")
            .filter((e) => e.appThread.id === l2Thread!.id && e.createOnly !== true),
          1,
        );
        // S1: Turn 2 re-establishes routing ownership parent-first (L1 before L2) via createOnly handshakes.
        const turn2CreateOnlyIds = agy.harness
          .eventsOf("app_thread.created")
          .filter((e) => e.createOnly === true)
          .map((e) => e.appThread.id);
        assert.deepEqual(turn2CreateOnlyIds, [l1Thread!.id, l2Thread!.id]);

        // S4: a previously idle tracked L2 wakes and reports idle BEFORE its closing reply flushes
        // to transcript.jsonl -> trailing drain captures the delayed reply without duplicate threads.
        yield* profile.writeJson(l2Id, "messages", "fast-wake.json", {
          id: "fast-wake",
          sender: SESSION_ID,
          recipient: l2Id,
          timestamp: "2026-12-28T07:05:00Z",
          priority: "MESSAGE_PRIORITY_HIGH",
          content: "Quick color grade tweak.",
        });
        yield* profile.writeJson(l1Id, "messages", "l2-fast-done.json", {
          id: "l2-fast-done",
          sender: l2Id,
          recipient: l1Id,
          timestamp: "2026-12-28T07:05:05Z",
          content: "Applied warm film LUT to shot 2.",
        });

        const turn3 = yield* agy.thread.startTurn("Check fast wake reply");
        assert.equal((yield* turn3.awaitTerminal()).status, "completed");
        // Delayed closing reply flushes after the idle report; trailing drain picks it up.
        yield* profile.writeTranscript(l2Id, [
          tStep(0, "SYSTEM_MESSAGE", "Direct visual breakdown and delegate previs."),
          tStep(1, "PLANNER_RESPONSE", undefined, {
            model: "gemini-4-neon-high",
            thinking: "Delegating to 3D Previs Producer.",
            tool_calls: [
              {
                name: "invoke_subagent",
                args: {
                  Role: '"3D Previs Producer"',
                  Prompt: '"Build 3D camera blocking."',
                },
              },
            ],
          }),
          tStep(2, "GENERIC", "Subagent launched."),
          tStep(
            3,
            "SYSTEM_MESSAGE",
            `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T07:03:00Z sender=${SESSION_ID} priority=MESSAGE_PRIORITY_HIGH content=Revise shot 2 framing.\n</SYSTEM_MESSAGE>`,
          ),
          tStep(4, "PLANNER_RESPONSE", "Updated shot 2 framing to 50mm lens."),
          tStep(
            5,
            "SYSTEM_MESSAGE",
            `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T07:05:00Z sender=${SESSION_ID} priority=MESSAGE_PRIORITY_HIGH content=Quick color grade tweak.\n</SYSTEM_MESSAGE>`,
          ),
          tStep(6, "PLANNER_RESPONSE", "Applied warm film LUT to shot 2."),
        ]);
        yield* TestClock.adjust("1 second");
        yield* agy.harness.awaitEventOf(
          "subagent.updated",
          (e) =>
            e.subagent.childThreadId === l2Thread!.id &&
            e.subagent.result === "Applied warm film LUT to shot 2.",
          "delayed L2 trailing drain reply",
        );
        assert.equal(latestSubagentFor(l2Thread!.id)?.status, "idle");
        assert.equal(latestSubagentFor(l2Thread!.id)?.result, "Applied warm film LUT to shot 2.");
        assert.equal(latestSubagentFor(l1Thread!.id)?.result, "Screenplay outline ready.");
        assert.equal(
          new Set(agy.harness.eventsOf("app_thread.created").map((e) => e.appThread.id)).size,
          3,
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "cascades Stop interruption and disk kill across all nested subagent levels without leaving orphan running nodes",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-ag-nested-stop-");
        const l1Id = "27c93034-0d11-412b-8901-2dbbbf098c52";
        const l2Id = "219be879-07b1-49e5-ac06-82541c411749";
        const l3Id = "06f48d24-39bd-45b2-a3f4-b518b5b4866c";
        const seedLevel = (parentId: string, childId: string, callId: string, role: string) =>
          Effect.all([
            profile.writeJson(parentId, "subagents", `${childId}.json`, {
              conversationId: childId,
              subagentDescriptor: { typeName: "self", role },
              state: "SUBAGENT_STATE_ALIVE",
            }),
            profile.writeJson(childId, "messages", "launch.json", {
              id: "launch",
              sender: parentId,
              recipient: childId,
              timestamp: "2026-12-28T07:00:00Z",
              content: `Work as ${role}`,
              sourceMetadata: {
                tool: {
                  conversationId: parentId,
                  toolCall: {
                    id: callId,
                    name: "invoke_subagent",
                    argumentsJson: JSON.stringify({ Role: role, Prompt: `Work as ${role}` }),
                  },
                },
              },
            }),
          ]);
        yield* seedLevel(SESSION_ID, l1Id, "call_research", "L1 Coordinator");
        yield* seedLevel(l1Id, l2Id, "call_l2", "L2 Director");
        yield* seedLevel(l2Id, l3Id, "call_l3", "L3 Producer");
        yield* profile.writeTranscript(l3Id, [
          tStep(0, "SYSTEM_MESSAGE", "Work as L3 Producer"),
          tStep(1, "PLANNER_RESPONSE", undefined, {
            tool_calls: [
              { name: "run_command", args: { CommandLine: '"blender -b scene.blend"' } },
            ],
          }),
          tStep(2, "GENERIC", "rendering...", { status: "RUNNING" }),
        ]);

        const agy = yield* openRunningCommand(
          {},
          { profileDirectory: profile.dir, detachedChild: true },
        );
        const turn = yield* agy.thread.startTurn("Render scene");
        yield* agy.awaitPromptSettled();
        yield* TestClock.adjust("1 second");

        const childThreads = [
          ...new Set(agy.harness.eventsOf("app_thread.created").map((e) => e.appThread.id)),
        ];
        assert.lengthOf(childThreads, 3);

        yield* turn.interrupt({ requestRuntimeRestart: true });
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");

        for (const childThreadId of childThreads) {
          const lastSub = agy.harness
            .eventsOf("subagent.updated")
            .findLast((e) => e.subagent.childThreadId === childThreadId)?.subagent;
          assert.equal(lastSub?.status, "interrupted");
          const lastRootNode = agy.harness
            .eventsOf("node.updated")
            .findLast(
              (e) => e.node.threadId === childThreadId && e.node.kind === "root_turn",
            )?.node;
          assert.equal(lastRootNode?.status, "interrupted");
        }
        const l3ThreadId = agy.harness
          .eventsOf("app_thread.created")
          .find((e) => e.appThread.title === "L3 Producer")?.appThread.id;
        const l3Cmd = agy.harness
          .turnItems()
          .findLast((i) => i.threadId === l3ThreadId && i.type === "command_execution");
        assert.equal(l3Cmd?.status, "interrupted");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "recursively rehydrates multi-level subagent lineage, statuses, and transcripts from disk on session/resume",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-ag-nested-resume-");
        const l1Id = "27c93034-0d11-412b-8901-2dbbbf098c53";
        const l2Id = "219be879-07b1-49e5-ac06-82541c411750";
        const l3Id = "06f48d24-39bd-45b2-a3f4-b518b5b4866d";
        const seedLevel = (parentId: string, childId: string, callId: string, role: string) =>
          Effect.all([
            profile.writeJson(parentId, "subagents", `${childId}.json`, {
              conversationId: childId,
              subagentDescriptor: { typeName: "self", role },
              state: "SUBAGENT_STATE_ALIVE",
            }),
            profile.writeJson(childId, "messages", "launch.json", {
              id: "launch",
              sender: parentId,
              recipient: childId,
              timestamp: "2026-12-28T07:00:00Z",
              content: `Resume task for ${role}`,
              sourceMetadata: {
                tool: {
                  conversationId: parentId,
                  toolCall: {
                    id: callId,
                    name: "invoke_subagent",
                    argumentsJson: JSON.stringify({
                      Role: role,
                      Prompt: `Resume task for ${role}`,
                    }),
                  },
                },
              },
            }),
          ]);

        // L1 and L2 are still running; L3 already finished and reported before the restart.
        // Also seed a roster-only swarm worker with an active helper to verify S1 on cold resume.
        const swarmWorkerId = "33333333-0d11-412b-8901-2dbbbf098c54";
        const swarmHelperId = "44444444-07b1-49e5-ac06-82541c411751";
        yield* seedLevel(SESSION_ID, l1Id, "call_l1_resumed", "Lead Screenwriter A");
        yield* seedLevel(l1Id, l2Id, "call_l2_resumed", "Film Director");
        yield* seedLevel(l2Id, l3Id, "call_l3_resumed", "3D Previs Producer");
        yield* seedLevel(swarmWorkerId, swarmHelperId, "call_helper_resumed", "Swarm Helper");
        yield* profile.writeJson(l2Id, "messages", "l3-done.json", {
          id: "l3-done",
          sender: l3Id,
          recipient: l2Id,
          timestamp: "2026-12-28T07:01:00Z",
          content: "Previs assets ready.",
        });
        yield* profile.writeJson(swarmWorkerId, "messages", "helper-done.json", {
          id: "helper-done",
          sender: swarmHelperId,
          recipient: swarmWorkerId,
          timestamp: "2026-12-28T07:01:00Z",
          content: "Helper report ready.",
        });
        yield* profile.writeJson(SESSION_ID, "swarm", "members.json", {
          title: "Swarm",
          members: {
            scout: {
              conversation_id: swarmWorkerId,
              role: "worker",
              desired_state: "RUNNING",
              phase: "RUNNING",
              wake_mode: "mentions",
            },
          },
        });
        yield* profile.writeTranscript(l1Id, [
          tStep(0, "SYSTEM_MESSAGE", "Resume task for Lead Screenwriter A"),
          tStep(1, "PLANNER_RESPONSE", "Waiting for Film Director."),
        ]);
        yield* profile.writeTranscript(l2Id, [
          tStep(0, "SYSTEM_MESSAGE", "Resume task for Film Director"),
          tStep(1, "PLANNER_RESPONSE", "Reviewing previs assets."),
        ]);
        yield* profile.writeTranscript(l3Id, [
          tStep(0, "SYSTEM_MESSAGE", "Resume task for 3D Previs Producer"),
          tStep(1, "PLANNER_RESPONSE", "Previs assets ready."),
        ]);
        yield* profile.writeTranscript(swarmHelperId, [
          tStep(0, "SYSTEM_MESSAGE", "Resume task for Swarm Helper"),
          tStep(1, "PLANNER_RESPONSE", "Helper report ready."),
        ]);

        const agy = yield* openAgyHarness({
          profileDirectory: profile.dir,
          initialNativeThreadId: SESSION_ID,
          runtime: {
            onPrompt: (_payload, _opts, ctrl) =>
              Effect.gen(function* () {
                yield* ctrl.emitSessionUpdate(u.msg("Resumed pipeline status."));
                yield* ctrl.emitSessionUpdate(AGY_USAGE);
                return END_TURN;
              }),
          },
        });
        const turn = yield* agy.thread.startTurn("Status update after restart");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message" && e.turnItem.status === "completed",
        );

        const createdEvents = agy.harness.eventsOf("app_thread.created");
        // S7: every resumed child (running, parked, and settled) uses createOnly to preserve titles.
        assert.isTrue(createdEvents.every((e) => e.createOnly === true));
        const created = createdEvents.map((e) => e.appThread);
        const l1Thread = created.find((t) => t.title === "Lead Screenwriter A");
        const l2Thread = created.find((t) => t.title === "Film Director");
        const l3Thread = created.find((t) => t.title === "3D Previs Producer");
        const workerThread = created.find((t) => t.title === "@scout");
        const helperThread = created.find((t) => t.title === "Swarm Helper");
        assert.isDefined(l1Thread);
        assert.isDefined(l2Thread);
        assert.isDefined(l3Thread);
        assert.isDefined(workerThread);
        assert.isDefined(helperThread);
        assert.equal(l1Thread!.lineage.parentThreadId, agy.threadId);
        assert.equal(l2Thread!.lineage.parentThreadId, l1Thread!.id);
        assert.equal(l3Thread!.lineage.parentThreadId, l2Thread!.id);
        assert.equal(workerThread!.lineage.parentThreadId, agy.threadId);
        assert.equal(helperThread!.lineage.parentThreadId, workerThread!.id);

        const latestSubagentFor = (childThreadId: ThreadId) =>
          agy.harness
            .eventsOf("subagent.updated")
            .findLast((e) => e.subagent.childThreadId === childThreadId)?.subagent;
        assert.equal(latestSubagentFor(l1Thread!.id)?.status, "running");
        assert.equal(latestSubagentFor(l2Thread!.id)?.status, "running");
        assert.equal(latestSubagentFor(l3Thread!.id)?.status, "idle");
        assert.equal(latestSubagentFor(l3Thread!.id)?.result, "Previs assets ready.");
        assert.equal(latestSubagentFor(helperThread!.id)?.result, "Helper report ready.");

        // S5: an interrupted child (killed L3) that wakes and finishes between polls updates both
        // its subagent status and its root_turn execution node from interrupted -> idle.
        yield* profile.writeJson(l2Id, "subagents", `${l3Id}.json`, {
          conversationId: l3Id,
          subagentDescriptor: { typeName: "self", role: "3D Previs Producer" },
          state: "SUBAGENT_STATE_KILLED",
        });
        yield* TestClock.adjust("5 seconds");
        // Finish L2 and L1 -> turn settles cleanly.
        yield* profile.writeJson(l1Id, "messages", "l2-done.json", {
          id: "l2-done",
          sender: l2Id,
          recipient: l1Id,
          timestamp: "2026-12-28T07:02:00Z",
          content: "Director done.",
        });
        yield* profile.writeJson(SESSION_ID, "messages", "l1-done.json", {
          id: "l1-done",
          sender: l1Id,
          recipient: SESSION_ID,
          timestamp: "2026-12-28T07:02:05Z",
          content: "Screenwriter done.",
        });
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.equal(latestSubagentFor(l2Thread!.id)?.status, "idle");
        assert.equal(latestSubagentFor(l1Thread!.id)?.status, "idle");

        // Now simulate L3 revived as ALIVE, woken, replied, and reported before Turn 2's reconcile.
        yield* profile.writeJson(l2Id, "subagents", `${l3Id}.json`, {
          conversationId: l3Id,
          subagentDescriptor: { typeName: "self", role: "3D Previs Producer" },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* profile.writeJson(l3Id, "messages", "revive-l3.json", {
          id: "revive-l3",
          sender: SESSION_ID,
          recipient: l3Id,
          timestamp: "2026-12-28T07:03:00Z",
          priority: "MESSAGE_PRIORITY_HIGH",
          content: "Re-render lighting.",
        });
        yield* profile.writeTranscript(l3Id, [
          tStep(0, "SYSTEM_MESSAGE", "Resume task for 3D Previs Producer"),
          tStep(1, "PLANNER_RESPONSE", "Previs assets ready."),
          tStep(2, "PLANNER_RESPONSE", "Lighting re-rendered."),
        ]);
        yield* profile.writeJson(l2Id, "messages", "l3-revived-done.json", {
          id: "l3-revived-done",
          sender: l3Id,
          recipient: l2Id,
          timestamp: "2026-12-28T07:03:05Z",
          content: "Lighting re-rendered.",
        });
        const turn2 = yield* agy.thread.startTurn("Check revived L3");
        assert.equal((yield* turn2.awaitTerminal()).status, "completed");
        assert.equal(latestSubagentFor(l3Thread!.id)?.status, "idle");
        assert.equal(latestSubagentFor(l3Thread!.id)?.result, "Lighting re-rendered.");
        assert.equal(
          agy.harness
            .eventsOf("node.updated")
            .findLast((e) => e.node.threadId === l3Thread!.id && e.node.kind === "root_turn")?.node
            .status,
          "idle",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { ending: "Stop", cancels: 1, status: "interrupted" },
    { ending: "a new message", cancels: 0, status: "interrupted" },
    { ending: "the agent exiting", cancels: 0, status: "failed" },
  ] as const)(
    "ends a run held open by a running command on $ending",
    ({ ending, cancels, status }) =>
      Effect.gen(function* () {
        const agy = yield* openRunningCommand({ WaitMsBeforeAsync: 10000 });
        const turn = yield* agy.thread.startTurn("chart");
        yield* agy.awaitPromptSettled();
        if (ending === "the agent exiting")
          yield* agy.controller().terminate(acpTransportError("agent exited"));
        else yield* turn.interrupt(ending === "Stop" ? { requestRuntimeRestart: true } : {});
        assert.equal((yield* turn.awaitTerminal()).status, status);
        assert.equal(agy.controller().cancels(), cancels);
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter executed model", () => {
  it.effect("records the model agy's transcript reports on the completed provider turn", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-model-");
      yield* profile.writeTranscript(SESSION_ID, [
        tStep(0, "USER_INPUT", undefined, { source: "USER_EXPLICIT" }),
        tStep(1, "PLANNER_RESPONSE", "T3 READY", { source: "MODEL", model: "gemini-test-high" }),
      ]);
      const agy = yield* openRunningCommand(
        {},
        { profileDirectory: profile.dir, initialToolCalls: [] },
      );
      assert.equal((yield* agy.thread.turn("hello")).terminal.status, "completed");
      assert.equal(
        agy.harness
          .eventsOf("provider_turn.updated")
          .findLast((e) => e.providerTurn.status === "completed")?.providerTurn.model,
        "gemini-test-high",
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter runtime mode ceiling", () => {
  const modesSetFor = Effect.fn("modesSetFor")(function* (
    pickedMode: string,
    modes: Pick<ProviderAdapter.ProviderAdapterRuntimePolicy, "runtimeMode" | "maxRuntimeMode">,
  ) {
    const instanceId = ProviderInstanceId.make("antigravity-ceiling-test");
    const agy = yield* openAgyHarness({
      instanceId,
      modelSelection: {
        instanceId,
        model: "gemini-test-low",
        options: [{ id: "_t3/session-mode", value: pickedMode }],
      },
      runtimePolicy: modes,
      runtime: { onSetMode: () => Effect.succeed({}) },
    });
    return agy.controller().modeWrites();
  });

  it.effect("does not apply a picked session mode above the thread's runtime mode", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* modesSetFor("yolo", { runtimeMode: "approval-required" }), [
        "default",
      ]);
      assert.deepEqual(
        yield* modesSetFor("auto_edit", {
          runtimeMode: "approval-required",
          maxRuntimeMode: "auto-accept-edits",
        }),
        ["default"],
      );
      assert.deepEqual(yield* modesSetFor("default", { runtimeMode: "auto-accept-edits" }), [
        "auto_edit",
        "default",
      ]);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("leaving Plan keeps the permission mode the thread has now", () =>
    Effect.gen(function* () {
      const agy = yield* openAgyHarness({ runtimeMode: "full-access", interactionMode: "plan" });
      yield* agy.thread.turn("proceed", {
        runtimePolicy: { runtimeMode: "approval-required", interactionMode: "default" },
      });
      assert.deepEqual(agy.controller().modeWrites().at(-1), "default");
    }).pipe(Effect.provide(layerSession)),
  );
});

// regression: #39917 a runtime replacing a dead agent must resume rather than dropping the model list
describe("AntigravityAdapter runtime restart", () => {
  const threadAfterExit = Effect.fn("threadAfterExit")(function* (omits: "load" | "first-resume") {
    const activations: Array<"load" | "resume"> = [];
    let resumeCalls = 0;
    let configOmitted = false;
    const unknownModelErr = () =>
      Effect.fail(
        acpRequestError({ code: -32602, message: "Unknown session config option: model" }),
      );
    const agy = yield* openAgyHarness({
      runtime: () => ({
        onLoadSession: (id) => {
          activations.push("load");
          configOmitted = omits === "load";
          return Effect.succeed(agyStartResult(id, { omitConfig: configOmitted }));
        },
        onResumeSession: (id) => {
          activations.push("resume");
          configOmitted = omits === "first-resume" && ++resumeCalls === 1;
          return Effect.succeed(agyStartResult(id, { omitConfig: configOmitted }));
        },
        onSetConfigOption: () =>
          configOmitted ? unknownModelErr() : Effect.succeed({ configOptions: agyConfigOptions() }),
        onSetModel: () => (configOmitted ? unknownModelErr() : Effect.void),
      }),
    });
    assert.equal((yield* agy.thread.turn("turn 1")).terminal.status, "completed");
    yield* agy.controller().terminate(acpTransportError("agent exited"));
    return { agy, activations };
  });

  it.effect("resumes the session when loading it would drop the model list", () =>
    Effect.gen(function* () {
      const { agy, activations } = yield* threadAfterExit("load");
      assert.equal((yield* agy.thread.turn("turn 2")).terminal.status, "completed");
      assert.deepEqual(activations, ["resume"]);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("activates the session again on the send after its model was rejected", () =>
    Effect.gen(function* () {
      const { agy, activations } = yield* threadAfterExit("first-resume");
      assert.instanceOf(
        yield* agy.thread.turn("turn 2").pipe(Effect.flip),
        ProviderAdapter.ProviderAdapterTurnStartError,
      );
      assert.equal((yield* agy.thread.turn("turn 3")).terminal.status, "completed");
      assert.deepEqual(activations, ["resume", "resume"]);
    }).pipe(Effect.provide(layerSession)),
  );
});

// regression: #58400 agy ignores the cwd sent with session/resume
describe("AntigravityAdapter workspace change", () => {
  const NATIVE_SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
  const openAfterMove = Effect.fn("openAfterMove")(function* (recordedCwd: "old" | "new") {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profile = yield* makeAgyProfile("t3-agy-move-");
    const checkout = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-checkout-" });
    const worktree = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-worktree-" });
    yield* fileSystem.writeFileString(
      path.join(profile.dir, "antigravity-acp", "conversations", `${NATIVE_SESSION_ID}.meta`),
      JSON.stringify({ cwd: recordedCwd === "old" ? checkout : worktree }),
    );
    const resumeSessionIds: Array<string | undefined> = [];
    yield* openAgyHarness({
      profileDirectory: profile.dir,
      cwd: worktree,
      initialNativeThreadId: NATIVE_SESSION_ID,
      ensureThread: false,
      runtime: (_index, input) => {
        resumeSessionIds.push(input.resumeSessionId);
        return {};
      },
    });
    return resumeSessionIds;
  });

  it.effect("starts a fresh session when the native session belongs to another checkout", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* openAfterMove("old"), [NATIVE_SESSION_ID, undefined]);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("resumes the native session recorded for the same checkout", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* openAfterMove("new"), [NATIVE_SESSION_ID]);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter session system prompt", () => {
  it.effect(
    "carries PR linking once per turn on 1.5.1, which does not advertise a system prompt append",
    () =>
      Effect.gen(function* () {
        const agy = yield* openAgyHarness({ agentVersion: "1.5.1" });
        yield* agy.thread.turn("open a PR");
        const sent = encodeJson(agy.controller().prompts()[0]?.prompt);
        assert.include(sent, "through the Antigravity harness, as gemini-test-low");
        assert.include(sent, "<pull_request_linking>");
        assert.isUndefined(agy.controller().attachedInput().sessionMeta?.(agyInit("1.5.1")));
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "carries Master Constitution and governing workspace AGENTS.md in session/new systemPrompt.append without repeating them per turn",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-sp-wire-" });
        const requestLog = path.join(logs, "requests.ndjson");
        const mockAgentPath = path.join(logs, "mock-agy-v1.mjs");
        yield* fileSystem.writeFileString(
          mockAgentPath,
          [
            'import * as fs from "node:fs";',
            'import * as readline from "node:readline";',
            "const logPath = process.env.T3_MOCK_REQUEST_LOG;",
            'const modelOption = { id: "model", name: "Model", type: "select", currentValue: "gemini-test-low", options: [{ value: "gemini-test-low", name: "Gemini Test Low" }] };',
            "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
            "const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');",
            'rl.on("line", (line) => {',
            "  if (!line.trim()) return;",
            "  const req = JSON.parse(line);",
            "  if (logPath) fs.appendFileSync(logPath, JSON.stringify(req) + '\\n');",
            '  if (req.method === "initialize") {',
            '    send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.5.12" }, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } }, authMethods: [{ id: "oauth-personal", name: "OAuth" }] } });',
            '  } else if (req.method === "authenticate" || req.method === "session/set_mode") {',
            '    send({ jsonrpc: "2.0", id: req.id, result: {} });',
            '  } else if (req.method === "session/new") {',
            '    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: "ag-session-1", configOptions: [modelOption] } });',
            '  } else if (req.method === "session/set_model" || req.method === "session/set_config_option") {',
            '    send({ jsonrpc: "2.0", id: req.id, result: { configOptions: [modelOption] } });',
            "  }",
            "});",
          ].join("\n"),
        );

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const promptReceived = yield* Deferred.make<Parameters<RuntimeService["prompt"]>[0]>();
        const instanceId = ProviderInstanceId.make("antigravity-sp-wire");
        const adapter = yield* makeAntigravityAdapter({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_MOCK_REQUEST_LOG: requestLog },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                prompt: (request) =>
                  Deferred.succeed(promptReceived, request).pipe(
                    Effect.andThen(runtime.prompt(request)),
                  ),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });

        const parentWorkspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-ag-sp-parent-",
        });
        const subProject = path.join(parentWorkspace, "barn-planner");
        yield* fileSystem.makeDirectory(subProject, { recursive: true });
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: subProject,
          masterAssistant: {
            path: parentWorkspace,
            constitutionPath: path.join(parentWorkspace, "constitution", "CONSTITUTION.md"),
            constitution: "# Master Constitution\nNever edit repos directly.",
          },
          agentWorkspaces: {
            workspaces: [{ name: "coding", description: "Coding.", path: parentWorkspace }],
            errors: [],
            activeWorkspace: null,
            governingWorkspace: {
              name: "coding",
              path: parentWorkspace,
              source: path.join(parentWorkspace, "AGENTS.md"),
              instructions: "# Coding Workspace\nNever skip verification.",
            },
          },
        });
        const threadId = ThreadId.make("thread-ag-sp-wire");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-ag-sp-wire"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* session
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now: yield* DateTime.now,
              messageText: "coordinate work",
            }),
          )
          .pipe(Effect.forkScoped);

        const sent = JSON.stringify((yield* Deferred.await(promptReceived)).prompt);
        const sessionNew = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                method?: string;
                params?: { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } };
              },
          )
          .find((request) => request.method === "session/new");
        const wireAppend = sessionNew?.params?._meta?.antigravity?.systemPrompt?.append ?? "";

        assert.include(sent, "through the Antigravity harness, as gemini-test-low");
        assert.notInclude(wireAppend, "<pull_request_linking>");
        assert.include(wireAppend, "<master_assistant>");
        assert.include(wireAppend, "Never edit repos directly.");
        assert.include(wireAppend, '<agent_workspace_instructions name="coding"');
        assert.include(wireAppend, "Never skip verification.");
        assert.notInclude(sent, "<pull_request_linking>");
        assert.notInclude(sent, "<master_assistant>");
        assert.notInclude(sent, "<agent_workspace_instructions");
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter update_steps checklist", () => {
  it.effect("shows agy's update_steps calls as the thread's task list, not tool rows", () =>
    Effect.gen(function* () {
      const agy = yield* openAgyHarness({
        runtime: {
          onPrompt: Effect.fn("updateSteps.onPrompt")(function* (_p, _o, ctrl) {
            const emitNorm = (update: EffectAcpSchema.SessionUpdate) =>
              ctrl.emitSessionUpdate(
                normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
              );
            for (const [idx, steps] of [
              [
                { title: "Create a.txt", status: "in_progress" },
                { title: "Create b.txt", status: "pending" },
              ],
              [
                { title: "Create a.txt", status: "done" },
                { title: "Create b.txt", status: "in_progress" },
              ],
            ].entries()) {
              const id = `update-steps-${idx + 1}`;
              yield* emitNorm(u.tc(id, "Run update_steps", "other", "in_progress", { steps }));
              yield* emitNorm(u.tcu(id, "completed"));
            }
            return END_TURN;
          }),
        },
      });
      yield* agy.thread.turn("create a.txt and b.txt");
      assert.deepEqual(
        agy.harness.turnItems().filter((i) => i.type === "dynamic_tool"),
        [],
      );
      assert.deepEqual(
        agy.harness
          .eventsOf("plan.updated")
          .flatMap((e) =>
            e.plan.kind === "todo_list" ? [e.plan.steps.map((s) => [s.text, s.status])] : [],
          )
          .at(-1),
        [
          ["Create a.txt", "completed"],
          ["Create b.txt", "running"],
        ],
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter mid-turn restart recovery", () => {
  // regression: #47620 silent prompt after usage_update once native log finishes recycles runtime
  it.effect(
    "completes a silent prompt after usage_update once the native log finishes and recycles the runtime",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-silent-");
        let pendingReply = true;
        const resumedSessions: Array<string> = [];
        const usageSent = yield* Deferred.make<void>();
        const pendingReplyHeld = yield* Deferred.make<void>();
        const replyVerified = yield* Deferred.make<void>();

        const agy = yield* openAgyHarness({
          profileDirectory: profile.dir,
          flavorOverrides: {
            hasPendingReply: () =>
              Effect.sync(() => pendingReply).pipe(
                Effect.tap((p) =>
                  Deferred.succeed(p ? pendingReplyHeld : replyVerified, undefined),
                ),
              ),
          },
          runtime: (index) => ({
            onResumeSession: (id) => {
              resumedSessions.push(id);
              return Effect.succeed(agyStartResult(id));
            },
            onPrompt:
              index > 0
                ? () => Effect.succeed(END_TURN)
                : Effect.fn("silentVerify.onPrompt")(function* (_p, _o, ctrl) {
                    yield* ctrl.emitSessionUpdate(u.msg("Recovered reply."));
                    yield* profile.writePlannerStep(0, { status: 3 });
                    yield* ctrl.emitSessionUpdate(AGY_USAGE);
                    yield* Deferred.succeed(usageSent, undefined);
                    return yield* Effect.never;
                  }),
          }),
        });
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* Deferred.await(usageSent);
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(pendingReplyHeld);
        assert.isTrue(Exit.isFailure(yield* agy.thread.startTurn("blocked").pipe(Effect.exit)));

        pendingReply = false;
        yield* agy.controller().emitSessionUpdate(u.msg(" Done."));
        yield* profile.writePlannerStep(1, { status: 3 });
        yield* agy.controller().emitSessionUpdate(AGY_USAGE);
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(replyVerified);

        const turn2 = yield* agy.thread.turn("turn 2");
        const firstTerminal = yield* turn1.awaitTerminal();
        assert.equal(firstTerminal.status, "completed");
        assert.isNull(firstTerminal.failure);
        assert.equal(turn2.terminal.status, "completed");
        assert.equal(agy.spawnCount(), 2);
        assert.deepEqual(resumedSessions, [SESSION_ID]);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: #53466 detach running non-daemon command after reply end so queued turns run and wake
  it.effect(
    "detaches a running background command after reply end so queued turns run and its completion wakes",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-detach-");
        const turn2UsageSent = yield* Deferred.make<void>();
        const turn3UsageSent = yield* Deferred.make<void>();
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.29",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            onFollowUpPrompt: ({ attempt, send }) =>
              Effect.gen(function* () {
                if (attempt === 2) {
                  yield* send(u.msg("Next message answered."));
                  yield* profile.writePlannerStep(2, { status: 3 });
                  yield* send(AGY_USAGE);
                  yield* Deferred.succeed(turn3UsageSent, undefined);
                  return END_TURN;
                }
                yield* send(u.msg("Queued check-in answered."));
                yield* profile.writePlannerStep(1, { status: 3 });
                yield* send(AGY_USAGE);
                yield* Deferred.succeed(turn2UsageSent, undefined);
                return undefined;
              }),
          },
        );
        assert.isTrue(agy.harness.session.backgroundTasksEndWithProcess);
        const pendingTask = [
          {
            taskId: agy.command.toolCallId,
            kind: "command" as const,
            description: agy.command.title,
            awaited: true as const,
          },
        ];

        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        const origCmd = agy.harness
          .turnItems(turn1)
          .find((i) => i.nativeItemRef?.nativeId === agy.command.toolCallId);
        assert.isDefined(origCmd);
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("5 seconds");
        yield* agy.send({
          sessionUpdate: "tool_call_update",
          ...agy.command,
          status: "in_progress",
          rawOutput: { output: "step 10/100" },
        });
        yield* TestClock.adjust("6 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");
        assert.equal(agy.controller().cancels(), 0);
        assert.isTrue(yield* Deferred.isDone(agy.prompts[0]!.released!));
        assert.equal(
          agy.harness.turnItems(turn1).find((i) => i.id === origCmd!.id)?.status,
          "running",
        );
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          pendingTask,
        );
        assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);

        const turn2 = yield* agy.thread.startTurn("turn 2");
        yield* Deferred.await(turn2UsageSent);
        yield* TestClock.adjust("10 seconds");
        assert.equal((yield* turn2.awaitTerminal()).status, "completed");
        assert.equal(agy.controller().cancels(), 0);
        assert.lengthOf(agy.prompts, 2);
        assert.isTrue(yield* Deferred.isDone(agy.prompts[1]!.released!));
        assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          pendingTask,
        );

        // regression: #57798 the next message must not wait for turn 2's still open RPC
        const turn3 = yield* agy.thread.startTurn("turn 3");
        yield* Deferred.await(turn3UsageSent);
        assert.lengthOf(agy.prompts, 3);
        yield* TestClock.adjust("10 seconds");
        assert.equal((yield* turn3.awaitTerminal()).status, "completed");

        yield* agy.send(u.cmdDone(agy.command));
        const completedCmd = yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
            e.turnItem.status === "completed",
        );
        assert.equal(completedCmd.turnItem.id, origCmd!.id);
        assert.lengthOf(agy.offers, 1);
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
        const wake = yield* agy.thread.startTurn("wake", agy.continuation);
        yield* TestClock.adjust("8 seconds");
        yield* agy.send(u.msg("Background fetch succeeded."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* wake.awaitTerminal()).status, "completed");
        assert.include(agy.harness.assistantText(wake), "Background fetch succeeded.");
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          [],
        );
        assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);
        yield* agy.releaseSteer;
        yield* Queue.take(agy.promptCallbacks);
        yield* Queue.take(agy.promptCallbacks);
        assert.isFalse(yield* agy.harness.session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: #55866 the wake turn must not keep advertising the command that woke it
  it.effect(
    "drops a finished detached command from pendingBackgroundTasks when its wake turn starts",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-wake-roster-");
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.29",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
          },
        );
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");
        assert.lengthOf(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks ?? [],
          1,
        );

        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
            e.turnItem.status === "completed",
        );
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
        const updatesBeforeWake = new Set(agy.harness.eventsOf("provider_thread.updated"));
        yield* agy.thread.startTurn("wake", agy.continuation);
        const wakeUpdate = yield* agy.harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.status === "active" && !updatesBeforeWake.has(e),
        );
        assert.deepEqual(wakeUpdate.providerThread.pendingBackgroundTasks ?? [], []);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "drops a finished detached command from pendingBackgroundTasks when its wake ends without starting",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-abandoned-wake-roster-");
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.29",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
          },
        );
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");
        assert.lengthOf(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks ?? [],
          1,
        );

        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
            e.turnItem.status === "completed",
        );
        assert.lengthOf(agy.offers, 1);
        // While the wake is still pending, the roster keeps holding the thread until it runs.
        assert.lengthOf(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks ?? [],
          1,
        );

        // The queued continuation ends before starting, so no wake turn will clear the roster.
        const updatesBeforeAbandon = new Set(agy.harness.eventsOf("provider_thread.updated"));
        yield* agy.offers[0]!.onRunEndedWithoutStarting!();
        const abandonedUpdate = yield* agy.harness.awaitEventOf(
          "provider_thread.updated",
          (e) => !updatesBeforeAbandon.has(e),
        );
        assert.equal(abandonedUpdate.providerThread.status, "idle");
        assert.deepEqual(abandonedUpdate.providerThread.pendingBackgroundTasks ?? [], []);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: #56585 a detached command blocked on stdin must not hold a finished thread forever
  it.effect("stops awaiting a detached command that never reports again", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-silent-");
      const agy = yield* openRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        {
          profileDirectory: profile.dir,
          agentVersion: "1.5.29",
          holdsFirstPrompt: true,
          skipInitialUsage: true,
        },
      );
      const turn1 = yield* agy.thread.startTurn("turn 1");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message",
      );
      yield* profile.writePlannerStep(0, { status: 3 });
      yield* agy.send(AGY_USAGE);
      yield* TestClock.adjust("11 seconds");
      assert.equal((yield* turn1.awaitTerminal()).status, "completed");
      const settledUpdates = new Set(agy.harness.eventsOf("provider_thread.updated"));
      assert.lengthOf([...settledUpdates].at(-1)?.providerThread.pendingBackgroundTasks ?? [], 1);

      yield* TestClock.adjust("3 hours");
      yield* Effect.yieldNow;
      const released = agy.harness
        .eventsOf("provider_thread.updated")
        .find(
          (event) =>
            !settledUpdates.has(event) &&
            (event.providerThread.pendingBackgroundTasks ?? []).length === 0,
        );
      assert.isDefined(released, "the thread still awaits a command silent for 3 hours");
      assert.isFalse(
        yield* agy.harness.session.hasPendingBackgroundWork!,
        "a detached command expired after 3 hours of silence must not pin idle cleanup forever",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "detaches a background command launched during a continuation turn, keeps awaiting while its task log grows past 30 minutes, preserves the runtime across a follow-up turn, and wakes on completion",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* makeAgyProfile("t3-agy-cont-bg-cmd-");
        const longCmd = {
          toolCallId: "call_long_cfd",
          kind: "execute" as const,
          title: "python solve_cfd.py",
          rawInput: { CommandLine: "python solve_cfd.py", WaitMsBeforeAsync: 10000 },
        };
        const writeTaskLog = (body: string) => {
          const file = path.join(
            profile.dir,
            "antigravity-acp",
            "brain",
            SESSION_ID,
            ".system_generated",
            "tasks",
            "task-20.log",
          );
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        const followUpUsageSent = yield* Deferred.make<void>();
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            onFollowUpPrompt: ({ send }) =>
              Effect.gen(function* () {
                yield* send(u.msg("Checked status: solver still running, ~3m left."));
                yield* profile.writePlannerStep(4, { status: 3 });
                yield* send(AGY_USAGE);
                yield* Deferred.succeed(followUpUsageSent, undefined);
                return undefined;
              }),
          },
        );

        // Turn 1 detaches its initial command and completes when that command wakes Turn 2.
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
            e.turnItem.status === "completed",
        );
        assert.lengthOf(agy.offers, 1);
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);

        // Turn 2 (continuation) launches a long non-daemon solver and finishes its interim reply.
        const turn2 = yield* agy.thread.startTurn("wake 1", agy.continuation);
        yield* agy.send({
          sessionUpdate: "tool_call",
          ...longCmd,
          status: "in_progress",
        });
        yield* profile.writeTranscript(SESSION_ID, [
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-24T12:23:44Z",
            tool_calls: [{ name: "run_command", args: { CommandLine: '"python solve_cfd.py"' } }],
          },
          {
            step_index: 2,
            type: "GENERIC",
            status: "RUNNING",
            created_at: "2026-12-24T12:23:51Z",
            content: `Tool is running as a background task with task id: ${SESSION_ID}/task-20`,
          },
        ]);
        yield* writeTaskLog("stage 1 started\n");
        yield* agy.send(u.msg("Long GPU solver started in background."));
        yield* profile.writePlannerStep(3, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn2.awaitTerminal()).status, "completed");

        const pendingLongTask = [
          {
            taskId: longCmd.toolCallId,
            kind: "command" as const,
            description: longCmd.title,
            awaited: true as const,
          },
        ];
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          pendingLongTask,
          "continuation turn must detach the long command as awaited so Master holds completion",
        );
        assert.equal(
          agy.harness.turnItems(turn2).find((i) => i.nativeItemRef?.nativeId === longCmd.toolCallId)
            ?.status,
          "running",
        );

        // Growing task-20.log keeps the command awaited past the 30-minute hold bound.
        yield* writeTaskLog("stage 1 started\nstage 2 converged\n");
        yield* TestClock.adjust("30 minutes");
        assert.equal(yield* Queue.take(agy.detachedCommandHoldChecks), "extended");
        yield* writeTaskLog("stage 1 started\nstage 2 converged\nspecies solve running\n");
        yield* TestClock.adjust("15 minutes");
        yield* Effect.yieldNow;
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          pendingLongTask,
          "active task log progress must keep the detached command awaited past 30 minutes",
        );
        assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);

        // An intervening user/Master turn finishes replying without recycling/killing agy.
        const turn3 = yield* agy.thread.startTurn("status check");
        yield* Deferred.await(followUpUsageSent);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn3.awaitTerminal()).status, "completed");
        assert.equal(agy.controller().cancels(), 0);
        assert.equal(
          agy.spawnCount(),
          1,
          "follow-up turn must keep the live runtime alive while the continuation command runs",
        );
        assert.isTrue(yield* Deferred.isDone(agy.prompts[1]!.released!));
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          pendingLongTask,
        );

        // When the long command finally completes, it updates its row and wakes the final turn.
        yield* agy.send(u.cmdDone(longCmd));
        const finishedLong = yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.nativeItemRef?.nativeId === longCmd.toolCallId &&
            e.turnItem.status === "completed",
        );
        assert.equal(
          finishedLong.turnItem.id,
          agy.harness.turnItems(turn2).find((i) => i.nativeItemRef?.nativeId === longCmd.toolCallId)
            ?.id,
        );
        assert.lengthOf(agy.offers, 2);
        yield* agy.offers[1]!.dispatchIfCurrent!(Effect.void);
        const turn4 = yield* agy.thread.startTurn("wake 2", agy.continuation);
        yield* agy.send(u.msg("All charts and final report generated."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* turn4.awaitTerminal()).status, "completed");
        assert.include(agy.harness.assistantText(turn4), "All charts and final report generated.");
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          [],
        );
        assert.equal(agy.spawnCount(), 1);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: #60043 a command started by a wake must survive a follow-up after the wake's hold expires
  it.effect(
    "keeps agy running for a wake's command after its hold expires and a follow-up ends",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-wake-hold-");
        const followUpUsageSent = yield* Deferred.make<void>();
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.29",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            onFollowUpPrompt: ({ send }) =>
              Effect.gen(function* () {
                yield* send(u.msg("The long build is still running."));
                yield* profile.writePlannerStep(2, { status: 3 });
                yield* send(AGY_USAGE);
                yield* Deferred.succeed(followUpUsageSent, undefined);
                return undefined;
              }),
          },
        );
        const longCommand = {
          toolCallId: "call_long_build",
          kind: "execute",
          title: "node long_build.mjs",
          rawInput: {
            CommandLine: "node long_build.mjs",
            WaitMsBeforeAsync: 5000,
            NotificationTimeoutSeconds: 3600,
          },
        } as const;

        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
            e.turnItem.status === "completed",
        );
        assert.lengthOf(agy.offers, 1);
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);

        const wake = yield* agy.thread.startTurn("wake", agy.continuation);
        yield* agy.send({
          sessionUpdate: "tool_call",
          ...longCommand,
          status: "in_progress",
        } as EffectAcpSchema.SessionUpdate);
        yield* agy.send(u.msg("Started the long build in the background."));
        yield* profile.writePlannerStep(1, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("31 minutes");
        assert.equal((yield* wake.awaitTerminal()).status, "completed");

        const followUp = yield* agy.thread.startTurn("is the build done?");
        yield* Deferred.await(followUpUsageSent);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* followUp.awaitTerminal()).status, "completed");
        // A recycle after the follow-up kills agy and with it the long build; the next send respawns it.
        yield* agy.thread.startTurn("next message");
        yield* TestClock.adjust("11 seconds");
        assert.equal(agy.spawnCount(), 1, "agy was restarted while the long build still ran");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not recycle the runtime on a follow-up prompt while a hold-expired command still runs",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-hold-surviving-");
        const followUpUsageSent = yield* Deferred.make<void>();
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            onFollowUpPrompt: ({ send }) =>
              Effect.gen(function* () {
                yield* send(u.msg("Still running."));
                yield* profile.writePlannerStep(1, { status: 3 });
                yield* send(AGY_USAGE);
                yield* Deferred.succeed(followUpUsageSent, undefined);
                return undefined;
              }),
          },
        );
        // Turn 1 never receives usage_update, so it settles at 30 minutes via pre-settle hold expiry.
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId,
        );
        yield* TestClock.adjust("30 minutes");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");
        assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);

        // Follow-up Turn 2 replies and gets usage_update while Turn 1's command still holds RPC open.
        const turn2 = yield* agy.thread.startTurn("turn 2");
        yield* Deferred.await(followUpUsageSent);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn2.awaitTerminal()).status, "completed");
        assert.equal(agy.controller().cancels(), 0);
        assert.equal(
          agy.spawnCount(),
          1,
          "retireFinishedSilentPrompt must not recycle agy while a hold-expired command survives",
        );
        assert.isTrue(yield* Deferred.isDone(agy.prompts[1]!.released!));

        // Late completion still wakes the thread on the same runtime.
        yield* agy.send(u.cmdDone(agy.command));
        assert.lengthOf(agy.offers, 1);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "re-verifies and protects a remaining live detached command when a sibling finishes during the reply grace window",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-sibling-grace-");
        const cmdA = {
          toolCallId: "call_cmd_a",
          kind: "execute" as const,
          title: "sleep 10",
          rawInput: { CommandLine: "sleep 10", WaitMsBeforeAsync: 500 },
        };
        const cmdB = {
          toolCallId: "call_cmd_b",
          kind: "execute" as const,
          title: "python solve_b.py",
          rawInput: { CommandLine: "python solve_b.py", WaitMsBeforeAsync: 500 },
        };
        const followUpUsageSent = yield* Deferred.make<void>();
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            initialToolCalls: [
              { sessionUpdate: "tool_call", ...cmdA, status: "in_progress" },
              { sessionUpdate: "tool_call", ...cmdB, status: "in_progress" },
            ],
            onFollowUpPrompt: ({ send }) =>
              Effect.gen(function* () {
                yield* send(u.msg("Checking in."));
                yield* profile.writePlannerStep(1, { status: 3 });
                yield* send(AGY_USAGE);
                yield* Deferred.succeed(followUpUsageSent, undefined);
                return undefined;
              }),
          },
        );
        const turn1 = yield* agy.thread.startTurn("start A and B");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        const turn2 = yield* agy.thread.startTurn("check in");
        yield* Deferred.await(followUpUsageSent);
        yield* TestClock.adjust("5 seconds");
        // Command A finishes mid-grace while command B stays silent and running.
        yield* agy.send(u.cmdDone(cmdA));
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn2.awaitTerminal()).status, "completed");
        assert.equal(agy.spawnCount(), 1, "must not recycle runtime while sibling B still runs");
        assert.equal(agy.controller().cancels(), 0);
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          [
            {
              taskId: cmdB.toolCallId,
              kind: "command",
              description: cmdB.title,
              awaited: true,
            },
          ],
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not release a detached command that received ACP progress while its disk check was in flight",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-toctou-detach-");
        let gateNextProbe = false;
        const probeEntered = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            readBackgroundCommandActivity: () =>
              Effect.gen(function* () {
                if (gateNextProbe) {
                  gateNextProbe = false;
                  yield* Deferred.succeed(probeEntered, undefined);
                  yield* Deferred.await(releaseProbe);
                }
                return {
                  tasks: new Map([
                    ["task-1", { token: "10:1000", command: "node fetch_throughput.mjs" }],
                  ]),
                };
              }),
          },
        );
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        gateNextProbe = true;
        yield* TestClock.adjust("30 minutes");
        yield* Deferred.await(probeEntered);
        // Fresh ACP progress lands while the 30m disk probe is still in flight.
        yield* agy.send({
          sessionUpdate: "tool_call_update",
          ...agy.command,
          status: "in_progress",
          rawOutput: { output: "step 50/100" },
        });
        yield* Deferred.succeed(releaseProbe, undefined);
        yield* TestClock.adjust("10 minutes");
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          [
            {
              taskId: agy.command.toolCallId,
              kind: "command",
              description: agy.command.title,
              awaited: true,
            },
          ],
          "stale disk probe must not drop a command refreshed during the read",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "revalidates post-settle hold expiry after an async disk probe when the command completes mid-probe",
    () =>
      Effect.gen(function* () {
        let probeCalls = 0;
        const expiryProbeEntered = yield* Deferred.make<void>();
        const releaseExpiryProbe = yield* Deferred.make<void>();
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            readBackgroundCommandActivity: () =>
              Effect.gen(function* () {
                probeCalls += 1;
                if (probeCalls === 2) {
                  yield* Deferred.succeed(expiryProbeEntered, undefined);
                  yield* Deferred.await(releaseExpiryProbe);
                }
                return {
                  tasks: new Map([
                    ["task-1", { token: "10:1000", command: "node fetch_throughput.mjs" }],
                  ]),
                };
              }),
          },
        );
        const turn1 = yield* agy.thread.startTurn("chart");
        yield* agy.awaitPromptSettled();
        yield* TestClock.adjust("30 minutes");
        yield* Deferred.await(expiryProbeEntered);
        // Command finishes and starts streaming its closing reply while the disk probe is in flight.
        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.send(u.msg("Chart completed right at 30m."));
        yield* Deferred.succeed(releaseExpiryProbe, undefined);
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");
        assert.include(agy.harness.assistantText(turn1), "Chart completed right at 30m.");
        assert.isFalse(yield* agy.harness.session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "tracks disk progress per command so a silent sibling releases without consuming a busy sibling's delta",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-per-task-");
        const cmdA = {
          toolCallId: "call_silent_a",
          kind: "execute" as const,
          title: "cat",
          rawInput: { CommandLine: "cat", WaitMsBeforeAsync: 500 },
        };
        const cmdB = {
          toolCallId: "call_busy_b",
          kind: "execute" as const,
          title: "python solve_b.py",
          rawInput: { CommandLine: "python solve_b.py", WaitMsBeforeAsync: 500 },
        };
        let tokenB = "10:1000";
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            initialToolCalls: [
              { sessionUpdate: "tool_call", ...cmdA, status: "in_progress" },
              { sessionUpdate: "tool_call", ...cmdB, status: "in_progress" },
            ],
            readBackgroundCommandActivity: () =>
              Effect.succeed({
                tasks: new Map([
                  ["task-1", { token: "0:1000", command: "cat" }],
                  ["task-2", { token: tokenB, command: "python solve_b.py" }],
                ]),
              }),
          },
        );
        const turn1 = yield* agy.thread.startTurn("start A and B");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        // Stagger B's deadline to +40m via ACP progress at +10m, and advance B's disk log at +20m.
        yield* TestClock.adjust("10 minutes");
        yield* agy.send({
          sessionUpdate: "tool_call_update",
          ...cmdB,
          status: "in_progress",
          rawOutput: { output: "epoch 1" },
        });
        yield* TestClock.adjust("10 minutes");
        tokenB = "200:2000";

        // At +30m, silent A is due and must release without piggybacking on B or consuming B's delta.
        yield* TestClock.adjust("10 minutes");
        assert.equal(yield* Queue.take(agy.detachedCommandHoldChecks), "released");
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          [
            {
              taskId: cmdB.toolCallId,
              kind: "command",
              description: cmdB.title,
              awaited: true,
            },
          ],
        );

        // At +40m, productive B is due and must see its own unconsumed tokenB advance and extend.
        yield* TestClock.adjust("10 minutes");
        assert.equal(yield* Queue.take(agy.detachedCommandHoldChecks), "extended");
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          [
            {
              taskId: cmdB.toolCallId,
              kind: "command",
              description: cmdB.title,
              awaited: true,
            },
          ],
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "requires positive disk termination evidence before reconciling lost ACP terminal updates and publishes cleared pending tasks durably",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-disk-reconcile-");
        let liveTasks = new Map<string, { readonly token: string; readonly command?: string }>();
        let terminatedTasks = new Map<string, { readonly command?: string }>();
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            readBackgroundCommandActivity: () =>
              Effect.succeed({ tasks: liveTasks, terminatedTasks }),
          },
        );
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        // Pre-flush empty transcript snapshot must NOT evict the newly detached command.
        assert.isTrue(
          yield* agy.harness.session.hasPendingBackgroundWork!,
          "pre-flush empty transcript must not purge a brand-new detached command",
        );

        // Once the transcript flushes the task live, bind it and keep awaiting.
        liveTasks = new Map([
          ["task-1", { token: "10:1000", command: "node fetch_throughput.mjs" }],
        ]);
        assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);

        // Positive termination evidence moves task-1 into terminatedTasks despite missing ACP cmdDone.
        liveTasks = new Map();
        terminatedTasks = new Map([["task-1", { command: "node fetch_throughput.mjs" }]]);
        assert.isFalse(
          yield* agy.harness.session.hasPendingBackgroundWork!,
          "positive disk termination must release the idle runtime pin",
        );
        assert.isFalse(
          yield* agy.harness.session.hasPendingBackgroundWork!,
          "reconciled idle state must stay false across subsequent checks",
        );
        const clearedEvent = yield* agy.harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.pendingBackgroundTasks !== undefined &&
            e.providerThread.pendingBackgroundTasks.length === 0,
        );
        assert.deepEqual(
          clearedEvent.providerThread.pendingBackgroundTasks,
          [],
          "evicting a disk-terminated awaited command must publish cleared pendingBackgroundTasks",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "settles softly at inactivity timeout without recycling when a detached command from an earlier turn still runs",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-inactivity-detached-");
        const followUpUsageSent = yield* Deferred.make<void>();
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            onFollowUpPrompt: ({ send }) =>
              Effect.gen(function* () {
                // Reply with usage_update but no new planner step in SQLite, so 10s verification
                // skips and the 15-minute inactivity watchdog decides this turn's fate.
                yield* send(u.msg("Waiting on detached job."));
                yield* send(AGY_USAGE);
                yield* Deferred.succeed(followUpUsageSent, undefined);
                return undefined;
              }),
          },
        );
        const turn1 = yield* agy.thread.startTurn("start job");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        const turn2 = yield* agy.thread.startTurn("follow-up");
        yield* Deferred.await(followUpUsageSent);
        yield* TestClock.adjust("15 minutes");
        assert.equal((yield* turn2.awaitTerminal()).status, "completed");
        assert.equal(
          agy.spawnCount(),
          1,
          "inactivity watchdog must settle softly rather than recycle agy while detached work runs",
        );
        assert.equal(agy.controller().cancels(), 0);
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          [
            {
              taskId: agy.command.toolCallId,
              kind: "command",
              description: agy.command.title,
              awaited: true,
            },
          ],
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "anchors continuation outcome checks after the prior turn's settled step without matching the prior turn's DONE row",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-fast-wake-");
        const longCmd = {
          toolCallId: "call_fast_wake_cmd",
          kind: "execute" as const,
          title: "python solve_fast.py",
          rawInput: { CommandLine: "python solve_fast.py", WaitMsBeforeAsync: 500 },
        };
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
          },
        );
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        // Start Continuation Turn 2 BEFORE SQLite flushes Turn 2's own planner row:
        // Turn 1's old DONE row at step 0 must NOT prematurely detach Turn 2.
        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
        const turn2 = yield* agy.thread.startTurn("wake", agy.continuation);
        yield* agy.send({ sessionUpdate: "tool_call", ...longCmd, status: "in_progress" });
        yield* agy.send(u.msg("Fast wake still writing planner row."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.lengthOf(
          agy.harness.terminals(),
          1,
          "prior turn's DONE planner row must not satisfy a continuation before its own step lands",
        );

        // Once Turn 2's own planner step lands and usage closes, Turn 2 detaches cleanly.
        yield* profile.writePlannerStep(2, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn2.awaitTerminal()).status, "completed");

        // Now verify the fast-wake race: Turn 3's planner step (idx 4) commits BEFORE Turn 3 starts,
        // right after Turn 2 settled at idx 2. Anchoring at Turn 2's settled idx 2 still observes idx 4.
        const secondCmd = {
          toolCallId: "call_fast_wake_cmd_2",
          kind: "execute" as const,
          title: "python solve_fast_2.py",
          rawInput: { CommandLine: "python solve_fast_2.py", WaitMsBeforeAsync: 500 },
        };
        yield* agy.send(u.cmdDone(longCmd));
        yield* profile.writePlannerStep(4, { status: 3 });
        yield* agy.offers[1]!.dispatchIfCurrent!(Effect.void);
        const turn3 = yield* agy.thread.startTurn("wake 2", agy.continuation);
        yield* agy.send({ sessionUpdate: "tool_call", ...secondCmd, status: "in_progress" });
        yield* agy.send(u.msg("Fast wake launched second background job."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn3.awaitTerminal()).status, "completed");
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          [
            {
              taskId: secondCmd.toolCallId,
              kind: "command",
              description: secondCmd.title,
              awaited: true,
            },
          ],
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "matches >8,000-char truncated ACP commands to full transcript commands instead of mistaking them for terminated",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-truncated-cmd-");
        const fullCommand = `python -c '${"a".repeat(8_500)}'`;
        const truncatedCommand = `${fullCommand.slice(0, 8_000)}\n\n[Command truncated]`;
        let diskToken = "10:1000";
        const agy = yield* openRunningCommand(
          { CommandLine: truncatedCommand, WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            commandTitle: truncatedCommand,
            readBackgroundCommandActivity: () =>
              Effect.succeed({
                tasks: new Map([["task-1", { token: diskToken, command: fullCommand }]]),
                terminatedTasks: new Map(),
              }),
          },
        );
        const turn1 = yield* agy.thread.startTurn("long cmd");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        diskToken = "256:2000";
        yield* TestClock.adjust("30 minutes");
        assert.equal(yield* Queue.take(agy.detachedCommandHoldChecks), "extended");
        assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          [
            {
              taskId: agy.command.toolCallId,
              kind: "command",
              description: truncatedCommand,
              awaited: true,
            },
          ],
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "binds duplicate concurrent commands 1-to-1 and does not refresh silent bound commands on unrelated continuation wakes",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-dup-bind-");
        const duplicateCmd = "python worker.py";
        const cmdB = {
          toolCallId: "call_dup_b",
          kind: "execute" as const,
          title: duplicateCmd,
          rawInput: { CommandLine: duplicateCmd, WaitMsBeforeAsync: 500 },
        };
        const unrelatedCmd = {
          toolCallId: "call_unrelated",
          kind: "execute" as const,
          title: "echo ping",
          rawInput: { CommandLine: "echo ping", WaitMsBeforeAsync: 500 },
        };
        let tokenB = "0:1000";
        const agy = yield* openRunningCommand(
          { CommandLine: duplicateCmd, WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            commandTitle: duplicateCmd,
            readBackgroundCommandActivity: () =>
              Effect.succeed({
                tasks: new Map([
                  ["task-1", { token: "0:1000", command: duplicateCmd }],
                  ["task-2", { token: tokenB, command: duplicateCmd }],
                ]),
                terminatedTasks: new Map(),
              }),
          },
        );
        const turn1 = yield* agy.thread.startTurn("start duplicates");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* agy.send({ sessionUpdate: "tool_call", ...cmdB, status: "in_progress" });
        yield* agy.send({ sessionUpdate: "tool_call", ...unrelatedCmd, status: "in_progress" });
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        // At +15m, unrelated command finishes and runs a continuation wake; bound silent task-1
        // must NOT get its 30m deadline refreshed by this unrelated wake.
        yield* TestClock.adjust("15 minutes");
        tokenB = "4096:2000";
        yield* agy.send(u.cmdDone(unrelatedCmd));
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
        const wake = yield* agy.thread.startTurn("wake unrelated", agy.continuation);
        yield* agy.send(u.msg("Unrelated command finished."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* wake.awaitTerminal()).status, "completed");

        // At +30m from detach (+15m after the unrelated wake), task-1 releases while task-2 extends.
        yield* TestClock.adjust("15 minutes");
        const outcomes = [
          yield* Queue.take(agy.detachedCommandHoldChecks),
          yield* Queue.take(agy.detachedCommandHoldChecks),
        ].toSorted();
        assert.deepEqual(outcomes, ["extended", "released"]);
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          [
            {
              taskId: cmdB.toolCallId,
              kind: "command",
              description: duplicateCmd,
              awaited: true,
            },
          ],
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not let non-terminal in_progress updates from prior detached commands cancel follow-up verification",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-detached-progress-verify-");
        const followUpUsageSent = yield* Deferred.make<void>();
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            onFollowUpPrompt: ({ send }) =>
              Effect.gen(function* () {
                yield* send(u.msg("Still waiting on detached command."));
                yield* profile.writePlannerStep(1, { status: 3 });
                yield* send(AGY_USAGE);
                yield* Deferred.succeed(followUpUsageSent, undefined);
                return undefined;
              }),
          },
        );
        const turn1 = yield* agy.thread.startTurn("start job");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        const turn2 = yield* agy.thread.startTurn("status check");
        yield* Deferred.await(followUpUsageSent);
        yield* TestClock.adjust("5 seconds");
        // Prior detached command emits non-terminal progress mid-grace.
        yield* agy.send({
          sessionUpdate: "tool_call_update",
          toolCallId: agy.command.toolCallId,
          status: "in_progress",
        });
        yield* TestClock.adjust("6 seconds");
        assert.equal(
          (yield* turn2.awaitTerminal()).status,
          "completed",
          "non-terminal updates on prior detached commands must not stall follow-up verification",
        );
        assert.equal(agy.spawnCount(), 1);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "settles post-settle command hold after 30 minutes of silence even if replyOpen never received usage_update",
    () =>
      Effect.gen(function* () {
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            skipInitialUsage: true,
          },
        );
        const turn1 = yield* agy.thread.startTurn("chart");
        yield* agy.awaitPromptSettled();
        // Assistant text opens replyOpen, but no closing usage_update ever arrives.
        yield* agy.send(u.msg("Running chart command without closing usage_update."));
        yield* TestClock.adjust("30 minutes");
        assert.equal(
          (yield* turn1.awaitTerminal()).status,
          "completed",
          "stale replyOpen without usage_update must not rearm post-settle hold expiry forever",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "advances the continuation outcome anchor across non-detaching continuation turns so a later continuation cannot match an earlier DONE row",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-cont-anchor-advance-");
        const cmd2 = {
          toolCallId: "call_cmd_2",
          kind: "execute" as const,
          title: "python job2.py",
          rawInput: { CommandLine: "python job2.py", WaitMsBeforeAsync: 500 },
        };
        const cmd3 = {
          toolCallId: "call_cmd_3",
          kind: "execute" as const,
          title: "python job3.py",
          rawInput: { CommandLine: "python job3.py", WaitMsBeforeAsync: 500 },
        };
        const cmd4 = {
          toolCallId: "call_cmd_4",
          kind: "execute" as const,
          title: "python job4.py",
          rawInput: { CommandLine: "python job4.py", WaitMsBeforeAsync: 500 },
        };
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
          },
        );
        // Turn 1 detaches agy.command and cmd2 at step 0.
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* agy.send({ sessionUpdate: "tool_call", ...cmd2, status: "in_progress" });
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        // Continuation B detaches cmd3 at step 2.
        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
        const turnB = yield* agy.thread.startTurn("wake B", agy.continuation);
        yield* agy.send({ sessionUpdate: "tool_call", ...cmd3, status: "in_progress" });
        yield* agy.send(u.msg("B launched cmd3."));
        yield* profile.writePlannerStep(2, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turnB.awaitTerminal()).status, "completed");

        // Continuation C completes normally via 3s debounce at step 4 (no detach).
        yield* agy.send(u.cmdDone(cmd2));
        yield* agy.offers[1]!.dispatchIfCurrent!(Effect.void);
        const turnC = yield* agy.thread.startTurn("wake C", agy.continuation);
        yield* agy.send(u.msg("C summarized cmd2."));
        yield* profile.writePlannerStep(4, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* turnC.awaitTerminal()).status, "completed");

        // Continuation D starts before SQLite flushes D's own step; C's DONE row at step 4
        // must NOT prematurely satisfy D.
        yield* agy.send(u.cmdDone(cmd3));
        yield* agy.offers[2]!.dispatchIfCurrent!(Effect.void);
        const turnD = yield* agy.thread.startTurn("wake D", agy.continuation);
        yield* agy.send({ sessionUpdate: "tool_call", ...cmd4, status: "in_progress" });
        yield* agy.send(u.msg("D launched cmd4."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.lengthOf(
          agy.harness.terminals(),
          3,
          "non-detaching continuation C's DONE row at step 4 must not satisfy continuation D",
        );

        // Once D writes step 6, D detaches cleanly.
        yield* profile.writePlannerStep(6, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turnD.awaitTerminal()).status, "completed");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "orders cross-turn disk task binding by arrival sequence so a newer turn's identical command cannot steal an older unbound command's task",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-cross-turn-bind-");
        const duplicateCmd = "python worker.py";
        const cmdB = {
          toolCallId: "call_turn2_worker",
          kind: "execute" as const,
          title: duplicateCmd,
          rawInput: { CommandLine: duplicateCmd, WaitMsBeforeAsync: 500 },
        };
        let liveTasks = new Map<string, { readonly token: string; readonly command?: string }>();
        let terminatedTasks = new Map<string, { readonly command?: string }>();
        const followUpReady = yield* Deferred.make<void>();
        const agy = yield* openRunningCommand(
          { CommandLine: duplicateCmd, WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            commandTitle: duplicateCmd,
            readBackgroundCommandActivity: () =>
              Effect.succeed({ tasks: liveTasks, terminatedTasks }),
            onFollowUpPrompt: ({ send }) =>
              Effect.gen(function* () {
                yield* send({ sessionUpdate: "tool_call", ...cmdB, status: "in_progress" });
                yield* send(u.msg("Started second identical worker."));
                yield* profile.writePlannerStep(1, { status: 3 });
                yield* send(AGY_USAGE);
                yield* Deferred.succeed(followUpReady, undefined);
                return undefined;
              }),
          },
        );
        // Turn 1 detaches cmdA before transcript.jsonl flushes, leaving cmdA unbound.
        const turn1 = yield* agy.thread.startTurn("start worker A");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        // Now cmdA's disk task-1 flushes before Turn 2 launches identical cmdB.
        liveTasks = new Map([["task-1", { token: "10:1000", command: duplicateCmd }]]);
        const turn2 = yield* agy.thread.startTurn("start worker B");
        yield* Deferred.await(followUpReady);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn2.awaitTerminal()).status, "completed");

        // When task-1 (cmdA) terminates on disk, only cmdA may be evicted; live cmdB must stay awaited.
        liveTasks = new Map();
        terminatedTasks = new Map([["task-1", { command: duplicateCmd }]]);
        assert.isTrue(
          yield* agy.harness.session.hasPendingBackgroundWork!,
          "terminating task-1 must evict older cmdA, never newer live cmdB",
        );
        const updatedEvent = yield* agy.harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.pendingBackgroundTasks?.length === 1 &&
            e.providerThread.pendingBackgroundTasks[0]?.taskId === cmdB.toolCallId,
        );
        assert.deepEqual(updatedEvent.providerThread.pendingBackgroundTasks, [
          {
            taskId: cmdB.toolCallId,
            kind: "command",
            description: duplicateCmd,
            awaited: true,
          },
        ]);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "reconciles a soft-settled prompt whose commands finish via mixed ACP terminal and disk termination evidence",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-mixed-terminal-reconcile-");
        const cmdY = {
          toolCallId: "call_cmd_y",
          kind: "execute" as const,
          title: "python solver_y.py",
          rawInput: { CommandLine: "python solver_y.py", WaitMsBeforeAsync: 500 },
        };
        let liveTasks = new Map([
          ["task-1", { token: "10:1000", command: "node fetch_throughput.mjs" }],
          ["task-2", { token: "10:1000", command: "python solver_y.py" }],
        ]);
        let terminatedTasks = new Map<string, { readonly command?: string }>();
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            readBackgroundCommandActivity: () =>
              Effect.succeed({ tasks: liveTasks, terminatedTasks }),
          },
        );
        const turn1 = yield* agy.thread.startTurn("start X and Y");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* agy.send({ sessionUpdate: "tool_call", ...cmdY, status: "in_progress" });
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        // Command X finishes normally via ACP cmdDone and its continuation wake completes.
        liveTasks = new Map([["task-2", { token: "10:1000", command: "python solver_y.py" }]]);
        terminatedTasks = new Map([["task-1", { command: "node fetch_throughput.mjs" }]]);
        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
        const wake = yield* agy.thread.startTurn("wake X", agy.continuation);
        yield* agy.send(u.msg("X finished, still waiting on Y."));
        yield* profile.writePlannerStep(2, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* wake.awaitTerminal()).status, "completed");
        assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);

        // Command Y finishes on disk with a lost ACP terminal update.
        liveTasks = new Map();
        terminatedTasks = new Map([
          ["task-1", { command: "node fetch_throughput.mjs" }],
          ["task-2", { command: "python solver_y.py" }],
        ]);
        assert.isFalse(
          yield* agy.harness.session.hasPendingBackgroundWork!,
          "mixed ACP-terminal X and disk-terminated Y must release pendingWirePrompts",
        );
        assert.isFalse(yield* agy.harness.session.hasPendingBackgroundWork!);
        const clearedEvent = yield* agy.harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.pendingBackgroundTasks !== undefined &&
            e.providerThread.pendingBackgroundTasks.length === 0,
        );
        assert.deepEqual(clearedEvent.providerThread.pendingBackgroundTasks, []);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not refresh an unbound silent command's 30-minute hold deadline on unrelated continuation wakes",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-unbound-no-wake-refresh-");
        const unrelatedCmd = {
          toolCallId: "call_unrelated_ping",
          kind: "execute" as const,
          title: "echo ping",
          rawInput: { CommandLine: "echo ping", WaitMsBeforeAsync: 500 },
        };
        const agy = yield* openRunningCommand(
          { CommandLine: "cat", WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            commandTitle: "cat",
            readBackgroundCommandActivity: () =>
              Effect.succeed({ tasks: new Map(), terminatedTasks: new Map() }),
          },
        );
        const turn1 = yield* agy.thread.startTurn("start silent unbound cmd");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* agy.send({ sessionUpdate: "tool_call", ...unrelatedCmd, status: "in_progress" });
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        // At +15m, unrelated command finishes and triggers a continuation wake.
        yield* TestClock.adjust("15 minutes");
        yield* agy.send(u.cmdDone(unrelatedCmd));
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
        const wake = yield* agy.thread.startTurn("unrelated wake", agy.continuation);
        yield* agy.send(u.msg("Ping finished."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* wake.awaitTerminal()).status, "completed");

        // At +30m from detach (+15m after the unrelated wake), silent unbound cat must release.
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(agy.detachedCommandHoldChecks), "released");
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          [],
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not let an already-completed sibling from a detached batch steal a later identical disk task during hold checks",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-completed-sibling-no-steal-");
        const duplicateCmd = "python worker.py";
        const cmdB = {
          toolCallId: "call_batch_worker_b",
          kind: "execute" as const,
          title: duplicateCmd,
          rawInput: { CommandLine: duplicateCmd, WaitMsBeforeAsync: 500 },
        };
        let liveTasks = new Map<string, { readonly token: string; readonly command?: string }>();
        const agy = yield* openRunningCommand(
          { CommandLine: duplicateCmd, WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.2",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            commandTitle: duplicateCmd,
            readBackgroundCommandActivity: () =>
              Effect.succeed({ tasks: liveTasks, terminatedTasks: new Map() }),
          },
        );
        // Turn 1 detaches both identical commands before transcript.jsonl flushes, leaving both unbound.
        const turn1 = yield* agy.thread.startTurn("start identical batch");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* agy.send({ sessionUpdate: "tool_call", ...cmdB, status: "in_progress" });
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        // At +5m, cmdA completes via ACP and its wake completes.
        yield* TestClock.adjust("5 minutes");
        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
        const wake = yield* agy.thread.startTurn("wake A", agy.continuation);
        yield* agy.send(u.msg("Worker A finished, Worker B still running."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* wake.awaitTerminal()).status, "completed");

        // Later, cmdB's live disk task flushes with growing output.
        liveTasks = new Map([["task-2", { token: "512:2000", command: duplicateCmd }]]);
        // At +30m from detach, cmdB's hold check must bind task-2 to cmdB (not stale completed cmdA) and extend.
        yield* TestClock.adjust("25 minutes");
        assert.equal(yield* Queue.take(agy.detachedCommandHoldChecks), "extended");
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          [
            {
              taskId: cmdB.toolCallId,
              kind: "command",
              description: duplicateCmd,
              awaited: true,
            },
          ],
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps an open prompt running when PLANNER_RESPONSE still has pending tool calls", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-toolcall-");
      const agy = yield* openRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        {
          profileDirectory: profile.dir,
          agentVersion: "1.5.29",
          holdsFirstPrompt: true,
          skipInitialUsage: true,
        },
      );
      yield* agy.thread.startTurn("turn 1");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message",
      );
      yield* profile.writePlannerStep(0, { status: 3, withToolCall: true });
      yield* agy.send(AGY_USAGE);
      yield* TestClock.adjust("2 minutes");
      assert.lengthOf(agy.harness.terminals(), 0);
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #47620 Stop on an unsettled prompt recycles the desynchronized agy process
  it.effect("recycles the Antigravity runtime after Stop on an unsettled prompt", () =>
    Effect.gen(function* () {
      const resumedSessions: Array<string> = [];
      const promptStarted = yield* Deferred.make<void>();
      const promptCancelled = yield* Deferred.make<void>();
      const agy = yield* openAgyHarness({
        runtime: (index) => ({
          onResumeSession: (id) => {
            resumedSessions.push(id);
            return Effect.succeed(agyStartResult(id));
          },
          onCancel: () => Deferred.succeed(promptCancelled, undefined).pipe(Effect.asVoid),
          onPrompt:
            index > 0
              ? () => Effect.succeed(END_TURN)
              : Effect.fn("stopRecycle.onPrompt")(function* () {
                  yield* Deferred.succeed(promptStarted, undefined);
                  yield* Deferred.await(promptCancelled);
                  return { stopReason: "cancelled" as const };
                }),
        }),
      });
      const turn1 = yield* agy.thread.startTurn("turn 1");
      yield* Deferred.await(promptStarted);
      yield* turn1.interrupt({ requestRuntimeRestart: true });
      assert.equal((yield* turn1.awaitTerminal()).status, "interrupted");
      assert.equal((yield* agy.thread.turn("turn 2")).terminal.status, "completed");
      assert.equal(agy.spawnCount(), 2);
      assert.deepEqual(resumedSessions, [SESSION_ID]);
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #47620 cancel agy auto-resume before RestartContinuation prompts unless detached subagents run
  it.effect.each([
    {
      label: "cancels before a restart continuation on a freshly resumed session",
      restartContinuation: true,
      withDetachedSubagent: false,
      expectedOps: ["cancel", "prompt", "prompt"],
    },
    {
      label: "skips cancel when detached subagents are still at work on disk",
      restartContinuation: true,
      withDetachedSubagent: true,
      expectedOps: ["prompt", "prompt"],
    },
    {
      label: "skips cancel on a regular turn after session/resume",
      restartContinuation: false,
      withDetachedSubagent: false,
      expectedOps: ["prompt", "prompt"],
    },
  ] as const)("$label", ({ restartContinuation, withDetachedSubagent, expectedOps }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* makeAgyProfile("t3-agy-resume-");
      if (withDetachedSubagent)
        yield* profile.seedSubagent("child-1", { toolCallId: "call_child" });
      const ops: Array<"cancel" | "prompt"> = [];
      const agy = yield* openAgyHarness({
        profileDirectory: profile.dir,
        initialNativeThreadId: SESSION_ID,
        runtime: {
          onCancel: () => Effect.sync(() => void ops.push("cancel")),
          onPrompt: Effect.fn("resumeCancel.onPrompt")(function* () {
            ops.push("prompt");
            if (withDetachedSubagent && ops.length === 1) {
              yield* fileSystem
                .remove(path.join(profile.brainDir(SESSION_ID, "subagents"), "child-1.json"))
                .pipe(Effect.ignore);
            }
            return END_TURN;
          }),
        },
      });
      const turnOpts: AdapterHarness.StartTurnOptions = restartContinuation
        ? {
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId: RunId.make("run:cut-short"),
          }
        : {};
      assert.equal(
        (yield* agy.thread.turn(
          restartContinuation ? "Continue where you left off." : "Hello",
          turnOpts,
        )).terminal.status,
        "completed",
      );
      assert.equal(
        (yield* agy.thread.turn(
          "second",
          restartContinuation ? { restartContinuationOfRunId: RunId.make("run:cut-short") } : {},
        )).terminal.status,
        "completed",
      );
      assert.deepEqual(ops, [...expectedOps]);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter forwarded child tool calls", () => {
  it.effect(
    "drops forwarded child tool updates without splitting replies, overwriting plans, or corrupting read repair",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const sharedPath = path.join(process.cwd(), "package.json");
        const childId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
        const rootRead = {
          toolCallId: "call_root_read",
          kind: "read",
          title: "Running client_view_file",
          locations: [{ path: sharedPath }],
        } as const;
        const agy = yield* openAgyHarness({
          runtime: {
            onPrompt: Effect.fn("forwardedChild.onPrompt")(function* (_p, _o, ctrl) {
              const emit = (update: EffectAcpSchema.SessionUpdate) =>
                ctrl.emitSessionUpdate(
                  normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
                );
              const serveRead = () =>
                ctrl.readTextFile({ sessionId: SESSION_ID, path: sharedPath }).pipe(Effect.orDie);

              // Early child fs/read_text_file arrives before its tool_call announcement.
              yield* serveRead();
              yield* emit({
                sessionUpdate: "tool_call",
                toolCallId: `${childId}:call_early_read`,
                kind: "read",
                title: "Running client_view_file",
                status: "in_progress",
                locations: [{ path: sharedPath }],
              });
              yield* emit(u.tcu(`${childId}:call_early_read`, "completed"));

              // Parent streams a reply while a background child runs tools, checklist updates, and reads.
              yield* emit(u.msg("**every "));
              yield* emit(u.tc(`${childId}:call_edit`, "Edit src/child.ts", "edit", "in_progress"));
              yield* emit({
                sessionUpdate: "tool_call_content_chunk",
                toolCallId: `${childId}:call_edit`,
                content: { type: "content", content: { type: "text", text: "child patch" } },
              } as EffectAcpSchema.SessionUpdate);
              yield* emit(u.tcu(`${childId}:call_edit`, "completed"));
              yield* emit(
                u.tc(`${childId}:call_steps`, "Run update_steps", "other", "in_progress", {
                  steps: [{ title: "Child checklist item", status: "in_progress" }],
                }),
              );
              yield* emit({
                sessionUpdate: "tool_call",
                toolCallId: `${childId}:call_read`,
                kind: "read",
                title: "Running client_view_file",
                status: "in_progress",
                locations: [{ path: sharedPath }],
              });
              yield* serveRead();
              yield* emit(u.tcu(`${childId}:call_read`, "completed"));
              yield* emit(u.msg("delegated worker**"));
              yield* emit(AGY_USAGE);

              // Root's own read of the same path must not consume the child's early read outcome.
              yield* emit({ sessionUpdate: "tool_call", ...rootRead, status: "in_progress" });
              yield* emit({ sessionUpdate: "tool_call_update", ...rootRead, status: "completed" });
              return END_TURN;
            }),
          },
        });

        yield* agy.thread.turn("summarize the delegated work");
        const events = agy.harness.events();

        const completedReplies = events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.status === "completed"
            ? [event.turnItem.text]
            : [],
        );
        assert.deepEqual(completedReplies, ["**every delegated worker**"]);

        const leakedChildItems = events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId?.startsWith(`${childId}:`) === true,
        );
        assert.deepEqual(leakedChildItems, []);
        assert.deepEqual(agy.harness.eventsOf("plan.updated"), []);

        const rootReadStatuses = events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === rootRead.toolCallId
            ? [event.turnItem.status]
            : [],
        );
        assert.deepEqual(rootReadStatuses, ["running", "completed"]);
      }).pipe(Effect.provide(layerSession)),
  );
});
