import {
  NodeId,
  NonNegativeInt,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as MasterAssistantService from "./MasterAssistantService.ts";
import * as MasterMemoryService from "./MasterMemoryService.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

it("truncates MEMORY.md at 200 lines and excludes frontmatter/comments from the count", () => {
  const header = "---\nname: index\n---\n<!-- comment line 1\ncomment line 2 -->\n";
  const lines = Array.from({ length: 210 }, (_, i) => `- [topic-${i}.md](memory/topic-${i}.md)`);
  const result = MasterMemoryService.truncateMemoryIndex(`${header}${lines.join("\n")}`);
  assert.isTrue(result.truncated);
  assert.equal(result.lineCount, 200);
  assert.include(result.text, "topic-0.md");
  assert.include(result.text, "topic-199.md");
  assert.notInclude(result.text, "topic-200.md");
  assert.include(result.text, "exceeded the 200-line / 25 KB index cap");
});

it("parses YAML frontmatter including multiline folded scalars and validates selected paths strictly", () => {
  const parsed = MasterMemoryService.parseMemoryFrontmatter(
    [
      "---",
      "name: real-db-tests",
      "description: >",
      "  Prefer real sqlite over mocks",
      "  for integration tests",
      "type: feedback",
      "modified: 2026-11-20T00:00:00Z",
      "---",
      "Rule body here.",
    ].join("\n"),
    {
      relativePath: "memory/real-db-tests.md",
      fullPath: "/tmp/master/memory/real-db-tests.md",
      mtimeMs: 0,
    },
  );
  assert.equal(parsed.name, "real-db-tests");
  assert.equal(parsed.type, "feedback");
  assert.equal(parsed.description, "Prefer real sqlite over mocks for integration tests");
  assert.equal(parsed.modifiedAtMs, Date.parse("2026-11-20T00:00:00Z"));

  const allowed = new Set(["memory/a.md", "memory/b.md"]);
  assert.deepStrictEqual(
    MasterMemoryService.validateSelectedMemoryPaths(
      ["memory/a.md", "memory/hallucinated.md", "memory/a.md", "memory/b.md"],
      allowed,
    ),
    ["memory/a.md", "memory/b.md"],
  );
});

it("enforces AutoDream 3 gates (volume, 24h interval, lock)", () => {
  const nowMs = Date.parse("2026-12-02T12:00:00.000Z");
  assert.isFalse(
    MasterMemoryService.shouldTriggerAutoDream(
      {
        lastDreamAt: null,
        eventsSinceDream: 4,
        completedThreadIds: [],
        lock: null,
        lastDreamDiff: null,
      },
      nowMs,
    ),
  );
  assert.isTrue(
    MasterMemoryService.shouldTriggerAutoDream(
      {
        lastDreamAt: null,
        eventsSinceDream: 5,
        completedThreadIds: [],
        lock: null,
        lastDreamDiff: null,
      },
      nowMs,
    ),
  );
  assert.isFalse(
    MasterMemoryService.shouldTriggerAutoDream(
      {
        lastDreamAt: "2026-12-02T01:00:00.000Z",
        eventsSinceDream: 10,
        completedThreadIds: [],
        lock: null,
        lastDreamDiff: null,
      },
      nowMs,
    ),
  );
  assert.isFalse(
    MasterMemoryService.shouldTriggerAutoDream(
      {
        lastDreamAt: "2026-11-30T00:00:00.000Z",
        eventsSinceDream: 10,
        completedThreadIds: [],
        lock: { pid: 123, startedAt: "2026-12-02T11:50:00.000Z", claimedThreadIds: [] },
        lastDreamDiff: null,
      },
      nowMs,
    ),
  );
  assert.isTrue(
    MasterMemoryService.shouldTriggerAutoDream(
      {
        lastDreamAt: "2026-11-30T00:00:00.000Z",
        eventsSinceDream: 5,
        completedThreadIds: [],
        lock: { pid: 123, startedAt: "2026-12-02T09:00:00.000Z", claimedThreadIds: [] },
        lastDreamDiff: null,
      },
      nowMs,
    ),
  );
});

it.effect(
  "serializes concurrent AutoDream signals, makes lock acquisition mutually exclusive, and preserves in-flight completions",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"));
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const memory = yield* MasterMemoryService.MasterMemoryService;

      // 5 distinct threads finishing concurrently must not lose increments.
      const taskIds = [
        "thread-task-1",
        "thread-task-2",
        "thread-task-3",
        "thread-task-4",
        "thread-task-5",
      ];
      yield* Effect.all(
        [
          ...taskIds.map((id) => memory.recordDreamSignal(root, id)),
          memory.recordDreamSignal(root, "thread-task-1"),
        ],
        { concurrency: "unbounded" },
      );

      const afterSignals = yield* memory.readDreamState(root);
      assert.equal(afterSignals.eventsSinceDream, 5);
      assert.equal(afterSignals.completedThreadIds.length, 5);

      // Two concurrent lock acquisitions must be mutually exclusive: exactly one true, one false.
      const [firstLock, secondLock] = yield* Effect.all(
        [memory.tryAcquireDreamLock(root), memory.tryAcquireDreamLock(root)],
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual([firstLock, secondLock].toSorted(), [false, true]);

      // A 6th task finishing while /dream is in progress must survive completeDreamPass.
      yield* memory.recordDreamSignal(root, "thread-task-6");
      yield* memory.completeDreamPass(root);

      const afterDream = yield* memory.readDreamState(root);
      assert.equal(afterDream.eventsSinceDream, 1);
      assert.deepStrictEqual(afterDream.completedThreadIds, ["thread-task-6"]);
      assert.isNull(afterDream.lock);
    }).pipe(Effect.provide(Layer.provideMerge(MasterMemoryService.layer, NodeServices.layer))),
);

it.effect(
  "runs side-query recall through the real TextGeneration structured decoder and distinguishes empty vs unavailable",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"));
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, "memory"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, "MEMORY.md"),
        "- [feedback-tests.md](memory/feedback-tests.md) - Use real DB in integration tests\n",
      );
      yield* fs.writeFileString(
        path.join(root, "memory", "feedback-tests.md"),
        [
          "---",
          "name: feedback-tests",
          "description: >",
          "  Always run integration tests",
          "  against real SQLite",
          "type: feedback",
          "modified: 2026-11-20T00:00:00Z",
          "---",
          "Never mock SQLite in integration tests.",
          "Why: Mocks hid a real migration regression.",
          "How to apply: Use temp SQLite files in server tests.",
        ].join("\n"),
      );

      let selectorCalls = 0;
      let nextRawReply = '{"paths": ["memory/feedback-tests.md"]}';
      // Exercise the real TextGenerationOperations.fromRunner + decodeJsonReply contract.
      const realTextGen = TextGenerationOperations.fromRunner("TestRunner", (request) => {
        selectorCalls += 1;
        return TextGenerationOperations.decodeJsonReply(request, "TestRunner", nextRawReply);
      });
      const textGenLayer = Layer.succeed(TextGeneration.TextGeneration, realTextGen);

      const serviceLayer = MasterMemoryService.layer.pipe(
        Layer.provide(textGenLayer),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const memory = yield* MasterMemoryService.MasterMemoryService;
        const ctx = yield* memory.readMemoryContext(root);
        assert.include(ctx.memoryIndex, "feedback-tests.md");
        assert.equal(ctx.headers.length, 1);
        assert.equal(
          ctx.headers[0]?.description,
          "Always run integration tests against real SQLite",
        );
        assert.include(ctx.memoryManifest, "memory/feedback-tests.md [feedback");

        const threadId = ThreadId.make("thread-master-1");
        const modelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
        };
        const firstRecall = yield* memory.recallForTurn({
          threadId,
          masterRoot: root,
          query: "Write integration tests for the new migration",
          modelSelection,
          headers: ctx.headers,
        });
        assert.equal(firstRecall.status, "recalled");
        if (firstRecall.status === "recalled") {
          assert.include(firstRecall.text, "<recalled_memories>");
          assert.include(firstRecall.text, "Never mock SQLite in integration tests.");
          assert.include(firstRecall.text, "verify named files, symbols, or state before acting");
        }
        assert.equal(selectorCalls, 1);

        // Already surfaced in this thread: should not call selector again when no unseen files exist.
        const secondRecall = yield* memory.recallForTurn({
          threadId,
          masterRoot: root,
          query: "Another test question",
          modelSelection,
          headers: ctx.headers,
        });
        assert.equal(secondRecall.status, "empty");
        assert.equal(selectorCalls, 1);

        // Clearing surfaced (e.g. after /compact) allows recall again; test valid empty JSON reply.
        yield* memory.clearSurfaced(threadId);
        nextRawReply = '{"paths": []}';
        const emptyReply = yield* memory.recallForTurn({
          threadId,
          masterRoot: root,
          query: "Unrelated question",
          modelSelection,
          headers: ctx.headers,
        });
        assert.equal(emptyReply.status, "empty");
        assert.equal(selectorCalls, 2);

        // Invalid structured output must report "unavailable" so caller can fall back to manifest.
        nextRawReply = "not valid json at all";
        const unavailableReply = yield* memory.recallForTurn({
          threadId,
          masterRoot: root,
          query: "Another question",
          modelSelection,
          headers: ctx.headers,
        });
        assert.equal(unavailableReply.status, "unavailable");
        assert.equal(selectorCalls, 3);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("builds compact diffs across added, modified, and deleted dream files", () => {
  const before = new Map<string, string>([
    ["MEMORY.md", "# Memory\n- old entry\n"],
    ["memory/stale.md", "obsolete\n"],
  ]);
  const after = new Map<string, string>([
    ["MEMORY.md", "# Memory\n- new entry\n"],
    ["memory/fresh.md", "---\nname: fresh\n---\nkeep this\n"],
  ]);

  const diff = MasterMemoryService.buildDreamFileDiff(before, after);
  assert.isNotNull(diff);
  assert.include(diff!, "--- MEMORY.md");
  assert.include(diff!, "- - old entry".replace("- - ", "-- "));
  assert.include(diff!, "+- new entry");
  assert.include(diff!, "+++ memory/fresh.md");
  assert.include(diff!, "--- memory/stale.md\n+++ /dev/null (deleted)");
  assert.isNull(MasterMemoryService.buildDreamFileDiff(after, after));
});

it.effect("persists previous-dream diff across back-to-back dream passes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"));
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(path.join(root, "memory"), { recursive: true });
    yield* fs.writeFileString(path.join(root, "MEMORY.md"), "# Memory\n- old\n");

    const memory = yield* MasterMemoryService.MasterMemoryService;

    // First dream pass sees no prior diff.
    const firstPass = yield* memory.beginDreamPass(root);
    assert.isNull(firstPass.lastDreamDiff);

    // Simulate edits made during the first dream pass.
    yield* fs.writeFileString(path.join(root, "MEMORY.md"), "# Memory\n- updated\n");
    yield* fs.writeFileString(path.join(root, "memory", "prefs.md"), "# Prefs\nconcise\n");
    yield* memory.completeDreamPass(root);

    // Queued second dream pass immediately sees the diff produced by the first pass.
    const secondPass = yield* memory.beginDreamPass(root);
    assert.isNotNull(secondPass.lastDreamDiff);
    assert.include(secondPass.lastDreamDiff!, "MEMORY.md");
    assert.include(secondPass.lastDreamDiff!, "+- updated");
    assert.include(secondPass.lastDreamDiff!, "memory/prefs.md");

    // Full structured unified patches are persisted in .change-history.jsonl.
    const history = yield* memory.listChangeHistory(root);
    assert.equal(history.length, 1);
    assert.equal(history[0]?.kind, "dream");
    const paths = history[0]?.files.map((file) => file.path) ?? [];
    assert.include(paths, "MEMORY.md");
    assert.include(paths, "memory/prefs.md");
  }).pipe(Effect.provide(Layer.provideMerge(MasterMemoryService.layer, NodeServices.layer))),
);

it.effect("records managed file edits and deletes in .change-history.jsonl", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-03T10:00:00Z"));
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const memory = yield* MasterMemoryService.MasterMemoryService;

    yield* memory.recordManagedFileChange({
      masterRoot: root,
      kind: "edit",
      relativePath: "AGENT.md",
      before: "# Rules\n- old rule\n",
      after: "# Rules\n- new rule\n- extra line\n",
    });
    yield* memory.recordManagedFileChange({
      masterRoot: root,
      kind: "edit",
      relativePath: "memory/obsolete.md",
      before: "# Old note\nremove me\n",
      after: null,
    });
    // Non-managed paths are ignored.
    yield* memory.recordManagedFileChange({
      masterRoot: root,
      kind: "edit",
      relativePath: "AGENTS.md",
      before: "a",
      after: "b",
    });

    const history = yield* memory.listChangeHistory(root);
    assert.equal(history.length, 2);
    assert.equal(history[0]?.files[0]?.path, "memory/obsolete.md");
    assert.equal(history[0]?.files[0]?.status, "deleted");
    assert.equal(history[1]?.files[0]?.path, "AGENT.md");
    assert.equal(history[1]?.files[0]?.status, "modified");
    assert.equal(history[1]?.files[0]?.additions, 2);
    assert.equal(history[1]?.files[0]?.deletions, 1);
    assert.include(history[1]?.files[0]?.patch ?? "", "+- new rule");
  }).pipe(Effect.provide(Layer.provideMerge(MasterMemoryService.layer, NodeServices.layer))),
);

it.effect(
  "shares one TextGeneration-backed MasterMemoryService across WorkspaceFileSystem and recallForTurn",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T09:00:00Z"));
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, "memory"), { recursive: true });
      yield* fs.writeFileString(path.join(root, "MEMORY.md"), "# Memory\n- initial\n");
      yield* fs.writeFileString(
        path.join(root, "memory", "prefs.md"),
        "---\nname: prefs\ndescription: User preferences\ntype: user\n---\nPrefer concise replies.\n",
      );

      const realTextGen = TextGenerationOperations.fromRunner("TestRunner", (request) =>
        TextGenerationOperations.decodeJsonReply(
          request,
          "TestRunner",
          '{"paths": ["memory/prefs.md"]}',
        ),
      );
      const layerMasterMemory = MasterMemoryService.layer.pipe(
        Layer.provide(Layer.succeed(TextGeneration.TextGeneration, realTextGen)),
      );
      const layerWorkspaceEntries = WorkspaceEntries.layer.pipe(
        Layer.provide(WorkspacePaths.layer),
      );
      const layerWorkspaceFileSystem = WorkspaceFileSystem.layer.pipe(
        Layer.provide(WorkspacePaths.layer),
        Layer.provide(layerWorkspaceEntries),
        Layer.provide(
          Layer.mock(KnownWorkspaces.KnownWorkspaces)({
            assertContains: () => Effect.void,
          }),
        ),
        Layer.provide(
          Layer.mock(MasterAssistantService.MasterAssistantService)({
            isMasterPath: (candidate) =>
              Effect.succeed(path.resolve(candidate) === path.resolve(root)),
            assembleAgentsMd: Effect.succeed(Option.none()),
          }),
        ),
      );
      // Mirrors server.ts: WorkspaceFileSystem is constructed above the TextGeneration-backed MasterMemoryService.
      const composedLayer = layerWorkspaceFileSystem.pipe(
        Layer.provideMerge(layerMasterMemory),
        Layer.provideMerge(ServerConfig.ServerConfig.layerTest(root, { prefix: "t3-master-di-" })),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const memory = yield* MasterMemoryService.MasterMemoryService;
        const workspaceFs = yield* WorkspaceFileSystem.WorkspaceFileSystem;

        const recall = yield* memory.recallForTurn({
          threadId: ThreadId.make("thread:master-di-check"),
          masterRoot: root,
          query: "How should replies be formatted?",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4-mini",
          },
        });
        assert.equal(recall.status, "recalled");

        yield* workspaceFs.writeFile({
          cwd: root,
          relativePath: "MEMORY.md",
          contents: "# Memory\n- updated via editor\n",
        });

        const history = yield* memory.listChangeHistory(root);
        assert.equal(history.length, 1);
        assert.equal(history[0]?.kind, "edit");
        assert.equal(history[0]?.files[0]?.path, "MEMORY.md");
      }).pipe(Effect.provide(composedLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "commits ordinary turn snapshots only on completed runs and ignores failed or cancelled turns",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T10:00:00Z"));
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, "memory"), { recursive: true });
      yield* fs.writeFileString(path.join(root, "MEMORY.md"), "# Memory\n- v1\n");

      const memory = yield* MasterMemoryService.MasterMemoryService;
      const threadId = ThreadId.make("thread:master-turn-snap");

      // Failed turn must discard snapshot and write nothing.
      const failedRunId = RunId.make("run:failed");
      yield* memory.beginTurnSnapshot(root, failedRunId);
      yield* fs.writeFileString(path.join(root, "MEMORY.md"), "# Memory\n- aborted\n");
      const failedRecorded = yield* memory.completeTurnSnapshot(root, {
        threadId,
        runId: failedRunId,
        commit: false,
      });
      assert.deepStrictEqual(failedRecorded, { hadSnapshot: true, recorded: false });
      assert.deepStrictEqual(yield* memory.listChangeHistory(root), []);

      // Completed turn commits real disk diff.
      const okRunId = RunId.make("run:completed");
      yield* memory.beginTurnSnapshot(root, okRunId);
      yield* fs.writeFileString(path.join(root, "MEMORY.md"), "# Memory\n- committed\n");
      yield* fs.writeFileString(path.join(root, "memory", "decision.md"), "# Decision\nkeep\n");
      const okRecorded = yield* memory.completeTurnSnapshot(root, {
        threadId,
        runId: okRunId,
        commit: true,
      });
      assert.deepStrictEqual(okRecorded, { hadSnapshot: true, recorded: true });
      const history = yield* memory.listChangeHistory(root);
      assert.equal(history.length, 1);
      assert.equal(history[0]?.kind, "turn");
      assert.deepStrictEqual(history[0]?.files.map((file) => file.path).toSorted(), [
        "MEMORY.md",
        "memory/decision.md",
      ]);
    }).pipe(Effect.provide(Layer.provideMerge(MasterMemoryService.layer, NodeServices.layer))),
);

it("extractCompletedTurnFileChanges skips failed items and splits Codex multi-file unified diffs", () => {
  const now = DateTime.makeUnsafe("2026-12-04T10:00:00.000Z");
  const baseItem = {
    id: TurnItemId.make("item:1"),
    threadId: ThreadId.make("thread:1"),
    runId: RunId.make("run:1"),
    nodeId: NodeId.make("node:1"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: NonNegativeInt.make(1),
    title: null,
    type: "file_change" as const,
    startedAt: null,
    completedAt: null,
    updatedAt: now,
  };
  const items: ReadonlyArray<OrchestrationV2TurnItem> = [
    {
      ...baseItem,
      id: TurnItemId.make("item:failed"),
      status: "failed",
      fileName: TrimmedNonEmptyString.make("MEMORY.md"),
      diffStr: "--- a/MEMORY.md\n+++ b/MEMORY.md\n@@ -1 +1 @@\n-a\n+b\n",
    },
    {
      ...baseItem,
      id: TurnItemId.make("item:cancelled"),
      status: "cancelled",
      fileName: TrimmedNonEmptyString.make("SOUL.md"),
      diffStr: "--- a/SOUL.md\n+++ b/SOUL.md\n@@ -1 +1 @@\n-a\n+b\n",
    },
    {
      ...baseItem,
      id: TurnItemId.make("item:multi"),
      status: "completed",
      fileName: TrimmedNonEmptyString.make("MEMORY.md"),
      diffStr: [
        "diff --git a/MEMORY.md b/MEMORY.md",
        "--- a/MEMORY.md",
        "+++ b/MEMORY.md",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "diff --git a/memory/notes.md b/memory/notes.md",
        "--- /dev/null",
        "+++ b/memory/notes.md",
        "@@ -0,0 +1 @@",
        "+added note",
        "diff --git a/unrelated.txt b/unrelated.txt",
        "--- /dev/null",
        "+++ b/unrelated.txt",
        "@@ -0,0 +1 @@",
        "+ignored",
      ].join("\n"),
    },
  ];
  const extracted = MasterMemoryService.extractCompletedTurnFileChanges("/master", items);
  assert.deepStrictEqual(
    extracted.map((entry) => ({ path: entry.path, status: entry.status })),
    [
      { path: "MEMORY.md", status: "modified" },
      { path: "memory/notes.md", status: "added" },
    ],
  );
});

it.effect(
  "enforces unified per-patch and total byte budgets and preserves history on non-NotFound read errors",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T11:00:00Z"));
      const baseFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* baseFs.makeTempDirectoryScoped();
      let failHistoryRead = false;

      const gatedFsLayer = Layer.succeed(FileSystem.FileSystem, {
        ...baseFs,
        readFileString: (filePath, encoding) =>
          failHistoryRead && filePath.endsWith(".change-history.jsonl")
            ? baseFs.readFileString(root, encoding)
            : baseFs.readFileString(filePath, encoding),
      });
      const serviceLayer = MasterMemoryService.layer.pipe(
        Layer.provide(gatedFsLayer),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const memory = yield* MasterMemoryService.MasterMemoryService;
        const hugePatch = `+${"中".repeat(20_000)}\n`;
        yield* memory.recordChangeFiles({
          masterRoot: root,
          kind: "turn",
          files: [
            {
              path: "MEMORY.md" as never,
              status: "modified",
              additions: 1 as never,
              deletions: 0 as never,
              patch: hugePatch,
            },
          ],
        });

        const afterHuge = yield* memory.listChangeHistory(root);
        assert.equal(afterHuge.length, 1);
        assert.isAtMost(
          Buffer.byteLength(afterHuge[0]!.files[0]!.patch, "utf8"),
          MasterMemoryService.CHANGE_HISTORY_FILE_PATCH_MAX_BYTES,
        );

        // A transient non-NotFound read error must NOT wipe existing history.
        failHistoryRead = true;
        yield* memory.recordManagedFileChange({
          masterRoot: root,
          kind: "edit",
          relativePath: "USER.md",
          before: "a",
          after: "b",
        });
        failHistoryRead = false;

        const preserved = yield* memory.listChangeHistory(root);
        assert.equal(preserved.length, 1);
        assert.equal(preserved[0]?.files[0]?.path, "MEMORY.md");

        // Total file size stays within CHANGE_HISTORY_MAX_TOTAL_BYTES under heavy writes.
        const chunkPatch = `+${"x".repeat(24 * 1024)}\n`;
        for (let i = 0; i < 30; i += 1) {
          yield* memory.recordChangeFiles({
            masterRoot: root,
            kind: "turn",
            files: [
              {
                path: `memory/topic-${i}.md` as never,
                status: "added",
                additions: 1 as never,
                deletions: 0 as never,
                patch: chunkPatch,
              },
            ],
          });
        }
        const raw = yield* baseFs.readFileString(
          path.join(root, "memory", ".change-history.jsonl"),
        );
        assert.isAtMost(
          Buffer.byteLength(raw, "utf8"),
          MasterMemoryService.CHANGE_HISTORY_MAX_TOTAL_BYTES + 16,
        );
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("refuses to follow symlinks for .change-history.jsonl and .dream-state.json", () =>
  Effect.gen(function* () {
    if (!symlinksSupported) return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped();
    const root = path.join(parent, "master");
    const outsideHistory = path.join(parent, "outside-history.txt");
    const outsideDream = path.join(parent, "outside-dream.txt");
    yield* fs.makeDirectory(path.join(root, "memory"), { recursive: true });
    yield* fs.writeFileString(outsideHistory, "ORIGINAL_HISTORY");
    yield* fs.writeFileString(outsideDream, "ORIGINAL_DREAM");
    yield* fs.symlink(outsideHistory, path.join(root, "memory", ".change-history.jsonl"));
    yield* fs.symlink(outsideDream, path.join(root, "memory", ".dream-state.json"));

    const memory = yield* MasterMemoryService.MasterMemoryService;
    yield* memory.recordManagedFileChange({
      masterRoot: root,
      kind: "edit",
      relativePath: "MEMORY.md",
      before: "old",
      after: "new",
    });
    yield* memory.recordDreamSignal(root, "thread:1");

    assert.equal(yield* fs.readFileString(outsideHistory), "ORIGINAL_HISTORY");
    assert.equal(yield* fs.readFileString(outsideDream), "ORIGINAL_DREAM");
    assert.deepStrictEqual(yield* memory.listChangeHistory(root), []);
  }).pipe(Effect.provide(Layer.provideMerge(MasterMemoryService.layer, NodeServices.layer))),
);

it.effect(
  "isolates concurrent Master turn change attribution and enforces Dream lock ownership across instances",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, "memory"), { recursive: true });
      yield* fs.writeFileString(path.join(root, "USER.md"), "# User\n- old\n");
      yield* fs.writeFileString(path.join(root, "MEMORY.md"), "# Memory\n");

      const memory = yield* MasterMemoryService.MasterMemoryService;
      const masterA = ThreadId.make("thread:master-a");
      const masterB = ThreadId.make("thread:master-b");
      const runA = RunId.make("run:master-a:1");
      const runB = RunId.make("run:master-b:1");

      // Both Master instances start concurrently from the same baseline.
      yield* memory.beginTurnSnapshot(root, runA);
      yield* memory.beginTurnSnapshot(root, runB);

      // Master A edits USER.md while Master B edits memory/topic.md.
      yield* fs.writeFileString(path.join(root, "USER.md"), "# User\n- updated by A\n");
      yield* fs.writeFileString(path.join(root, "memory", "topic.md"), "# Topic\nBy B\n");

      // Master B finishes first while Master A is still active: only memory/topic.md is attributed to B.
      const topicDiff = MasterMemoryService.buildMasterChangeFiles(
        new Map(),
        new Map([["memory/topic.md", "# Topic\nBy B\n"]]),
      );
      const resB = yield* memory.completeTurnSnapshot(root, {
        threadId: masterB,
        runId: runB,
        commit: true,
        turnFileChanges: topicDiff,
      });
      assert.isTrue(resB.recorded);

      // Master A finishes next: memory/topic.md baseline was advanced, so only USER.md is attributed to A.
      const resA = yield* memory.completeTurnSnapshot(root, {
        threadId: masterA,
        runId: runA,
        commit: true,
      });
      assert.isTrue(resA.recorded);

      const history = yield* memory.listChangeHistory(root, 10);
      const entryA = history.find((entry) => entry.runId === runA);
      const entryB = history.find((entry) => entry.runId === runB);
      assert.equal(entryA?.threadId, masterA);
      assert.deepStrictEqual(
        entryA?.files.map((file) => file.path),
        ["USER.md"],
      );
      assert.equal(entryB?.threadId, masterB);
      assert.deepStrictEqual(
        entryB?.files.map((file) => file.path),
        ["memory/topic.md"],
      );

      // Dream lock ownership: a second Dream thread cannot release the active owner's lock.
      const dreamOwner = ThreadId.make("thread:dream-owner");
      const dreamOther = ThreadId.make("thread:dream-other");
      for (let i = 1; i <= 5; i += 1) {
        yield* memory.recordDreamSignal(root, `task:${i}`);
      }
      assert.isTrue(yield* memory.tryAcquireDreamLock(root, dreamOwner));
      yield* memory.releaseDreamLock(root, dreamOther);
      const stillLocked = yield* memory.readDreamState(root);
      assert.equal(stillLocked.lock?.ownerThreadId, dreamOwner);
      yield* memory.releaseDreamLock(root, dreamOwner);
      const unlocked = yield* memory.readDreamState(root);
      assert.isNull(unlocked.lock);
    }).pipe(Effect.provide(Layer.provideMerge(MasterMemoryService.layer, NodeServices.layer))),
);
