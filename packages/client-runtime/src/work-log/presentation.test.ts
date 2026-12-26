import { describe, expect, it } from "vite-plus/test";

import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { mSource, type M } from "gt-i18n";

import {
  applyLiveThinkingTimer,
  createInitialLiveThinkingDisplay,
  createLiveThinkingController,
  LIVE_THINKING_BUFFER_MS,
  LIVE_THINKING_CLEAR_MS,
  LIVE_THINKING_LINE_INTERVAL_MS,
  LIVE_THINKING_MIN_DWELL_MS,
  liveThinkingBlocks,
  planLiveThinkingTimer,
  reconcileLiveThinkingDisplay,
} from "./liveThinking.js";
import {
  contextCompactionTokenCounts,
  liveThoughtLine,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolItemForDisplay,
  type WorkLogPresentationEntry,
  workEntryIndicatesToolFailure,
  workEntryDisplayIndicatesToolFailure,
  workEntriesViewedImages,
} from "./presentation.js";

describe("contextCompactionTokenCounts", () => {
  it("formats both counts in the given locale", () => {
    expect(
      contextCompactionTokenCounts(
        { status: "completed", beforeTokenCount: 45_600, afterTokenCount: 12_500 },
        "de",
      ),
    ).toEqual({ before: "45,6K", after: "12,5K" });
  });
});

describe("liveThoughtLine", () => {
  it.each([
    [
      "Use **bold**, ***both***, 这是**重点**内容 and **Read**/**Write**.",
      "Use bold, both, 这是重点内容 and Read/Write.",
    ],
    ["Use foo**bar**baz now.", "Use foobarbaz now."],
    [
      "Use **API**s, (**a note**) and **npm test**(ci) now.",
      "Use APIs, (a note) and npm test(ci) now.",
    ],
    ["Check **/usr/bin/** now.", "Check /usr/bin/ now."],
    ["Check **/usr/bin** now.", "Check /usr/bin now."],
    [
      "Check **/path with spaces/** now, then **/my dir/**.",
      "Check /path with spaces/ now, then /my dir/.",
    ],
    ["**Exploring apps/web/**\n\nI need to look at the rows.", "Exploring apps/web/"],
    ["Use **multiple\nlines** now.", "Use multiple lines now."],
    ["**Inspecting the repo\n\nCheck packages/**", "Inspecting the repo Check packages/**"],
    [
      "Compare **/*.ts, packages/**/src/**/*.ts, and dist/**.",
      "Compare **/*.ts, packages/**/src/**/*.ts, and dist/**.",
    ],
    [
      "Compare **/*.ts, **/foo/**, and dist/**, then verify **bold**/path and (a+b)**2 = 4.",
      "Compare **/*.ts, **/foo/**, and dist/**, then verify bold/path and (a+b)**2 = 4.",
    ],
    ["Ignore **\\node_modules and build\\** here.", "Ignore **\\node_modules and build\\** here."],
    [
      "Compute 2**3 = 8, (a+b)**(n-1), arr[i]**2, and 2 ** 3.",
      "Compute 2**3 = 8, (a+b)**(n-1), arr[i]**2, and 2 ** 3.",
    ],
    [
      "Square (a+b)**2 and (c)**(d), then f(**opts).",
      "Square (a+b)**2 and (c)**(d), then f(**opts).",
    ],
    ["Redacted ****1234 here.", "Redacted ****1234 here."],
    ["Search `**/foo/**` and `2**3` next.", "Search **/foo/** and 2**3 next."],
    ["Check **the `**/*.ts` glob** in dist/** now.", "Check the **/*.ts glob in dist/** now."],
  ])("strips bold markers and keeps literal double asterisks in %j", (thought, expected) => {
    expect(liveThoughtLine(thought)).toBe(expected);
  });

  it.each([
    ["**First**\n\nBody.\n\n**Second**\n\nMore.\n\n**Third**\n", "Third"],
    ["**First**\r\n\r\nBody.\r\n\r\n**Second**\r\n", "Second"],
    ["**First**\n\n**Note:**", "First"],
    ["**First**\n\n```md\n**Not a heading**\n```\n", "First"],
    ["**First**\n\n````\n```\n**Still code**\n````\n\n**Second**\n", "Second"],
    ["**First**\n\n```inline```\n\n**Second**\n", "Second"],
  ])("follows the latest completed heading outside fenced code in %j", (thought, expected) => {
    expect(liveThoughtLine(thought)).toBe(expected);
  });

  it.each([
    ["See [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) now.", "See Foo now."],
    ["See [Foo](https://example.com/a\\)b) now.", "See Foo now."],
    ["See ![diagram](img_(1).png) and [docs](https://x.dev).", "See diagram and docs."],
  ])("keeps only the label of a markdown link in %j", (thought, expected) => {
    expect(liveThoughtLine(thought)).toBe(expected);
  });
});

function commandItem(
  fields: Partial<Extract<OrchestrationV2TurnItem, { type: "command_execution" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> {
  return {
    id: TurnItemId.make("command"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-08T00:00:00.000Z"),
    type: "command_execution",
    input: 'rg "command not found"',
    ...fields,
  };
}

describe("workEntryIndicatesToolFailure", () => {
  const base = {
    id: "w1",
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
  };

  it.each([
    [{ exitCode: 2 }, true],
    [{ output: "sh: missing-command: command not found" }, true],
  ] as const)(
    "preserves command failure state after removing displayed output: %j",
    (fields, failed) => {
      const structuredPayload = commandItem(fields);
      const entry: WorkLogPresentationEntry = {
        ...base,
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
        structuredPayload,
      };
      expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(failed);
      expect(JSON.stringify(toolItemForDisplay(structuredPayload))).not.toContain('"output":');
    },
  );

  it.each(["logs/app.log:12: Error: ENOENT: no such file or directory"])(
    "trusts a zero exit code over failure text in the output and command: %s",
    (output) => {
      const entry: WorkLogPresentationEntry = {
        ...base,
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
        command: 'rg -n "ENOENT|exit code" logs fixtures',
        structuredPayload: commandItem({ output, exitCode: 0, outputIndicatesFailure: true }),
      };
      expect(workEntryIndicatesToolFailure(entry)).toBe(false);
      expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
    },
  );
});

describe("resolveWorkEntryToolPresentation", () => {
  it("shows returned MCP errors as failures even in the live activity row", () => {
    const entry: WorkLogPresentationEntry = {
      id: "clone",
      createdAt: "2026-09-19T00:00:00.000Z",
      tone: "tool",
      label: "T3-code.t3_project_clone",
      toolLifecycleStatus: "inProgress",
      itemType: "dynamic_tool",
      toolData: { output: { isError: true } },
    };
    expect(resolveWorkEntryToolPresentation(entry)?.displayName).toBe(
      "Failed to clone a repository",
    );
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(true);
    const childFailure = {
      ...entry,
      label: "T3-code.task_status",
      toolLifecycleStatus: "completed" as const,
      toolData: { output: { taskId: "child", status: "failed", summary: "command not found" } },
    };
    expect(workEntryDisplayIndicatesToolFailure(childFailure)).toBe(false);
  });
  it.each(["mcp__t3-code__preview_click", "T3-code.preview_click"])(
    "recognizes browser tool names across providers: %s",
    (label) => {
      expect(resolveWorkEntryToolPresentation({ label })).toEqual({
        displayName: "Clicking in the preview browser",
        icon: "browser",
      });
    },
  );
});

describe("liveThinkingBlocks", () => {
  const summarize = (blocks: ReturnType<typeof liveThinkingBlocks>) =>
    blocks.map((block) => ({
      key: block.key,
      heading: block.heading,
      lines: block.lines.map((line) => line.text),
    }));

  it("groups a bold heading with its paragraph and splits later headings into new blocks", () => {
    const blocks = liveThinkingBlocks(
      "**Checking settings**\n\nI need to inspect SettingsPanels.tsx. Then wire mobile.\n\n**Designing reveal**\n\nKeep the height fixed and replace blocks cleanly.",
    );
    expect(summarize(blocks)).toEqual([
      {
        key: "0",
        heading: "Checking settings",
        lines: ["I need to inspect SettingsPanels.tsx.", "Then wire mobile."],
      },
      {
        key: "1",
        heading: "Designing reveal",
        lines: ["Keep the height fixed and replace blocks cleanly."],
      },
    ]);
  });

  it("keeps the same block key and earlier lines stable while streaming into a heading block", () => {
    const step1 = liveThinkingBlocks("**Analyzing");
    const step2 = liveThinkingBlocks("**Analyzing**");
    const step3 = liveThinkingBlocks("**Analyzing**\n\nFirst sentence.");
    const step4 = liveThinkingBlocks("**Analyzing**\n\nFirst sentence. Second sentence.");

    expect(summarize(step1)).toEqual([{ key: "0", heading: "Analyzing", lines: [] }]);
    expect(summarize(step2)).toEqual([{ key: "0", heading: "Analyzing", lines: [] }]);
    expect(summarize(step3)).toEqual([
      { key: "0", heading: "Analyzing", lines: ["First sentence."] },
    ]);
    expect(summarize(step4)).toEqual([
      { key: "0", heading: "Analyzing", lines: ["First sentence.", "Second sentence."] },
    ]);
    expect(step4[0]?.lines.map((line) => line.id)).toEqual(["0:0", "0:1"]);
  });

  it("splits plain prose paragraphs and paginates long CJK or English paragraphs", () => {
    const blocks = liveThinkingBlocks(
      "第一句先检查设置面板。第二句看看移动端。第三句确认国际化。第四句检查测试。第五句准备验证。",
      { maxLinesPerBlock: 3 },
    );
    expect(summarize(blocks)).toEqual([
      {
        key: "0",
        heading: null,
        lines: ["第一句先检查设置面板。", "第二句看看移动端。", "第三句确认国际化。"],
      },
      {
        key: "1",
        heading: null,
        lines: ["第四句检查测试。", "第五句准备验证。"],
      },
    ]);
  });

  it("keeps complete sentences intact across block boundaries without orphaned fragments or streaming block jumps", () => {
    const s1 = "The import cycle appears to be the root cause.";
    const s2 =
      "`ProjectService.ts` relies on `KnownWorkspaces.ts`, which in turn depends on `MasterAssistantService.ts`, creating a circular dependency.";
    const s3Prefix = "The problematic line within `ProjectService` suggests premature evaluation";
    const s3Full = `${s3Prefix} during initialization.`;
    const s4 =
      "The lazy loading in the `Effect.gen` function provides a clue for mitigating the top-level-evaluation issue.";

    const midStream = liveThinkingBlocks(`${s1} ${s2} ${s3Prefix}`);
    const afterS3 = liveThinkingBlocks(`${s1} ${s2} ${s3Full}`);
    const full = liveThinkingBlocks(`${s1} ${s2} ${s3Full} ${s4}`);

    // While sentence 3 streams past a single visual line, it stays in block 0 instead of jumping.
    expect(midStream).toHaveLength(1);
    expect(afterS3).toHaveLength(1);
    expect(afterS3[0]?.lines.at(-1)?.text).toBe(
      "The problematic line within ProjectService suggests premature evaluation during initialization.",
    );

    // Sentence 4 opens block 1 cleanly with no orphaned trailing word from sentence 3,
    // and preserves inline code markdown for rich rendering on web.
    expect(summarize(full)).toEqual([
      {
        key: "0",
        heading: null,
        lines: [
          "The import cycle appears to be the root cause.",
          "ProjectService.ts relies on KnownWorkspaces.ts, which in turn depends on MasterAssistantService.ts, creating a circular dependency.",
          "The problematic line within ProjectService suggests premature evaluation during initialization.",
        ],
      },
      {
        key: "1",
        heading: null,
        lines: [
          "The lazy loading in the Effect.gen function provides a clue for mitigating the top-level-evaluation issue.",
        ],
      },
    ]);
    expect(full[1]?.lines[0]?.markdown).toBe(s4);
  });

  it("still paginates an unusually long unpunctuated run so it never overflows the fixed viewport", () => {
    const unpunctuated = Array.from({ length: 45 }, (_, index) => `word${index}`).join(" ");
    const blocks = liveThinkingBlocks(unpunctuated, { maxVisualWidth: 40, maxLinesPerBlock: 3 });
    expect(blocks.length).toBeGreaterThan(1);
    expect(blocks.every((block) => block.lines.length > 0)).toBe(true);
  });

  it("reveals streamed lines one by one, dwells before clearing, and swaps to the newest block", () => {
    const initialBlocks = liveThinkingBlocks("**Checking settings**");
    let state = createInitialLiveThinkingDisplay({
      scopeKey: "thread-1:t1",
      blockKey: "thread-1:t1:0",
      block: initialBlocks[0],
      blockCount: initialBlocks.length,
      active: true,
      reducedMotion: false,
    });
    expect(state).toMatchObject({
      scopeKey: "thread-1:t1",
      blockKey: "thread-1:t1:0",
      revealedCount: 1,
      phase: "showing",
    });
    expect(
      planLiveThinkingTimer(state!, {
        latestBlockKey: "thread-1:t1:0",
        active: true,
        elapsedSinceShownMs: 0,
      }),
    ).toBeNull();

    // Same block receives two body lines: reconciles in place without clearing, then reveals line by line.
    const streamedBlocks = liveThinkingBlocks(
      "**Checking settings**\n\nFirst sentence. Second sentence.",
    );
    state = reconcileLiveThinkingDisplay(state, {
      scopeKey: "thread-1:t1",
      blockKey: "thread-1:t1:0",
      block: streamedBlocks[0],
      blockCount: streamedBlocks.length,
      active: true,
      reducedMotion: false,
    });
    expect(state).toMatchObject({ blockKey: "thread-1:t1:0", revealedCount: 1, phase: "showing" });
    expect(
      planLiveThinkingTimer(state!, {
        latestBlockKey: "thread-1:t1:0",
        active: true,
        elapsedSinceShownMs: 100,
      }),
    ).toEqual({ kind: "reveal-next", delayMs: LIVE_THINKING_LINE_INTERVAL_MS });

    state = applyLiveThinkingTimer(state, "reveal-next");
    expect(state?.revealedCount).toBe(2);
    state = applyLiveThinkingTimer(state, "reveal-next");
    expect(state?.revealedCount).toBe(3);

    // New block arrives early: respects remaining dwell time, then clears, then commits the latest block.
    const nextBlocks = liveThinkingBlocks(
      "**Checking settings**\n\nFirst sentence. Second sentence.\n\n**Next phase**\n\nThird sentence.",
    );
    const nextBlock = nextBlocks.at(-1)!;
    expect(
      planLiveThinkingTimer(state!, {
        latestBlockKey: "thread-1:t1:1",
        active: true,
        elapsedSinceShownMs: 250,
      }),
    ).toEqual({ kind: "begin-clear", delayMs: LIVE_THINKING_MIN_DWELL_MS - 250 });

    state = applyLiveThinkingTimer(state, "begin-clear");
    expect(state?.phase).toBe("clearing");
    expect(
      planLiveThinkingTimer(state!, {
        latestBlockKey: "thread-1:t1:1",
        active: true,
        elapsedSinceShownMs: 650,
        elapsedSinceClearingMs: 70,
      }),
    ).toEqual({ kind: "commit-cleared", delayMs: LIVE_THINKING_CLEAR_MS - 70 });

    state = applyLiveThinkingTimer(state, "commit-cleared", {
      scopeKey: "thread-1:t1",
      blockKey: "thread-1:t1:1",
      block: nextBlock,
      active: true,
    });
    expect(state).toMatchObject({
      scopeKey: "thread-1:t1",
      blockKey: "thread-1:t1:1",
      revealedCount: 1,
      phase: "showing",
    });
    expect(state?.block.heading).toBe("Next phase");

    // Committing after the thought stops streaming reveals every slot immediately.
    const settled = applyLiveThinkingTimer(state, "commit-cleared", {
      scopeKey: "thread-1:t1",
      blockKey: "thread-1:t1:1",
      block: nextBlock,
      active: false,
    });
    expect(settled).toMatchObject({
      scopeKey: "thread-1:t1",
      blockKey: "thread-1:t1:1",
      revealedCount: 2,
      phase: "showing",
    });

    // Reduced motion swaps immediately with every slot revealed.
    const reduced = reconcileLiveThinkingDisplay(state, {
      scopeKey: "thread-1:t1",
      blockKey: "thread-1:t1:1",
      block: nextBlock,
      blockCount: nextBlocks.length,
      active: true,
      reducedMotion: true,
    });
    expect(reduced).toMatchObject({
      scopeKey: "thread-1:t1",
      blockKey: "thread-1:t1:1",
      revealedCount: 2,
      phase: "showing",
    });
  });

  it("resets immediately when the thread or thought scope changes on a recycled row", () => {
    const [threadABlock] = liveThinkingBlocks("Thread A thought.");
    const [threadBBlock] = liveThinkingBlocks("Thread B thought. Second sentence.");

    const threadAState = createInitialLiveThinkingDisplay({
      scopeKey: "thread-a:thought-1",
      blockKey: "thread-a:thought-1:0",
      block: threadABlock,
      blockCount: 1,
      active: true,
      reducedMotion: false,
    })!;

    // Switching threads or reasoning items must never dwell on or leak the prior scope's text.
    const switched = reconcileLiveThinkingDisplay(threadAState, {
      scopeKey: "thread-b:thought-1",
      blockKey: "thread-b:thought-1:0",
      block: threadBBlock,
      blockCount: 1,
      active: true,
      reducedMotion: false,
    });
    expect(switched).toMatchObject({
      scopeKey: "thread-b:thought-1",
      blockKey: "thread-b:thought-1:0",
      phase: "showing",
      revealedCount: 1,
    });
    expect(switched?.block.lines[0]?.text).toBe("Thread B thought.");

    // Same when the prior scope was mid-clear.
    const clearingA = applyLiveThinkingTimer(threadAState, "begin-clear");
    const switchedFromClearing = reconcileLiveThinkingDisplay(clearingA, {
      scopeKey: "thread-b:thought-2",
      blockKey: "thread-b:thought-2:0",
      block: threadBBlock,
      blockCount: 1,
      active: false,
      reducedMotion: false,
    });
    expect(switchedFromClearing).toMatchObject({
      scopeKey: "thread-b:thought-2",
      blockKey: "thread-b:thought-2:0",
      phase: "showing",
      revealedCount: 2,
    });
  });

  it("buffers a tiny opening fragment of an incoming block briefly before clearing the current block", () => {
    const [firstBlock] = liveThinkingBlocks("First paragraph done.");
    const state = createInitialLiveThinkingDisplay({
      scopeKey: "thread-1:t1",
      blockKey: "thread-1:t1:0",
      block: firstBlock,
      blockCount: 1,
      active: true,
      reducedMotion: false,
    })!;

    const [, tinyIncoming] = liveThinkingBlocks("First paragraph done.\n\nThe lazy");
    // Even after the current block finished dwelling, wait up to LIVE_THINKING_BUFFER_MS for a tiny fragment.
    expect(
      planLiveThinkingTimer(state, {
        latestBlockKey: "thread-1:t1:1",
        latestBlock: tinyIncoming,
        active: true,
        elapsedSinceShownMs: LIVE_THINKING_MIN_DWELL_MS + 100,
        elapsedSinceLatestBlockMs: 50,
      }),
    ).toEqual({ kind: "begin-clear", delayMs: LIVE_THINKING_BUFFER_MS - 50 });

    // Once the buffer expires or the stream stops, clear immediately so nothing gets stuck.
    expect(
      planLiveThinkingTimer(state, {
        latestBlockKey: "thread-1:t1:1",
        latestBlock: tinyIncoming,
        active: true,
        elapsedSinceShownMs: LIVE_THINKING_MIN_DWELL_MS + 400,
        elapsedSinceLatestBlockMs: LIVE_THINKING_BUFFER_MS,
      }),
    ).toEqual({ kind: "begin-clear", delayMs: 0 });
    expect(
      planLiveThinkingTimer(state, {
        latestBlockKey: "thread-1:t1:1",
        latestBlock: tinyIncoming,
        active: false,
        elapsedSinceShownMs: 0,
        elapsedSinceLatestBlockMs: 0,
      }),
    ).toEqual({ kind: "begin-clear", delayMs: 0 });

    // As soon as a full sentence arrives, no extra buffer wait is needed.
    const [, readyIncoming] = liveThinkingBlocks(
      "First paragraph done.\n\nThe lazy loading works.",
    );
    expect(
      planLiveThinkingTimer(state, {
        latestBlockKey: "thread-1:t1:1",
        latestBlock: readyIncoming,
        active: true,
        elapsedSinceShownMs: LIVE_THINKING_MIN_DWELL_MS + 100,
        elapsedSinceLatestBlockMs: 0,
      }),
    ).toEqual({ kind: "begin-clear", delayMs: 0 });
  });
});

describe("workEntriesViewedImages", () => {
  const read = (
    id: string,
    path: string,
    toolLifecycleStatus: NonNullable<WorkLogPresentationEntry["toolLifecycleStatus"]>,
  ): WorkLogPresentationEntry => ({
    id,
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
    tone: "tool",
    itemType: "dynamic_tool",
    viewedImagePath: path,
    toolLifecycleStatus,
  });

  it("marks an image pending until a Read of it finishes", () => {
    expect(
      workEntriesViewedImages([
        read("done", "/repo/a.png", "completed"),
        read("running", "/repo/b.png", "inProgress"),
        read("missing", "/repo/c.png", "failed"),
        read("again", "/repo/a.png", "inProgress"),
      ]),
    ).toEqual([
      { path: "/repo/a.png", pending: false },
      { path: "/repo/b.png", pending: true },
    ]);
    expect(
      workEntriesViewedImages([
        read("running", "/repo/b.png", "inProgress"),
        read("done", "/repo/b.png", "completed"),
      ]),
    ).toEqual([{ path: "/repo/b.png", pending: false }]);
  });
});

describe("createLiveThinkingController", () => {
  it("matches full liveThinkingBlocks across character-by-character incremental streaming", () => {
    const fullText = [
      "**Checking settings**",
      "",
      "First sentence inspects SettingsPanels.tsx. Second sentence checks mobile.",
      "",
      "**Designing reveal**",
      "",
      "Keep the viewport height fixed. Replace blocks cleanly without jumps.",
    ].join("\n");

    const controller = createLiveThinkingController({ maxVisualWidth: 56 });
    for (let length = 1; length <= fullText.length; length += 1) {
      const prefix = fullText.slice(0, length);
      controller.update({
        scopeKey: "t1:r1",
        text: prefix,
        active: true,
        reducedMotion: true,
        paused: false,
      });
      const expected = liveThinkingBlocks(prefix, { maxVisualWidth: 56 }).at(-1);
      const snapshot = controller.getSnapshot();
      if (!expected) {
        expect(snapshot).toBeNull();
      } else {
        expect(snapshot?.blockKey).toBe(`t1:r1:${expected.key}`);
        expect(snapshot?.heading).toBe(expected.heading);
        expect(snapshot?.visibleLines).toEqual(expected.lines);
      }
    }
    controller.dispose();
  });

  it("reveals lines on schedule, dwells before clearing, and swaps to the next block", () => {
    let clock = 0;
    const timers: Array<{ id: number; at: number; fn: () => void }> = [];
    let nextId = 1;
    const controller = createLiveThinkingController({
      now: () => clock,
      setTimeout: (fn, delayMs) => {
        const id = nextId++;
        timers.push({ id, at: clock + delayMs, fn });
        return id as unknown as ReturnType<typeof globalThis.setTimeout>;
      },
      clearTimeout: (handle) => {
        const idx = timers.findIndex((entry) => entry.id === (handle as unknown as number));
        if (idx >= 0) timers.splice(idx, 1);
      },
    });
    const advanceBy = (ms: number) => {
      clock += ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > clock) break;
        timers.shift();
        next.fn();
      }
    };

    controller.update({
      scopeKey: "t1:r1",
      text: "**Step 1**\n\nAlpha. Beta.",
      active: true,
      reducedMotion: false,
      paused: false,
    });
    expect(controller.getSnapshot()?.showHeading).toBe(true);
    expect(controller.getSnapshot()?.visibleLines).toHaveLength(0);

    advanceBy(LIVE_THINKING_LINE_INTERVAL_MS);
    expect(controller.getSnapshot()?.visibleLines.map((line) => line.text)).toEqual(["Alpha."]);

    advanceBy(LIVE_THINKING_LINE_INTERVAL_MS);
    expect(controller.getSnapshot()?.visibleLines.map((line) => line.text)).toEqual([
      "Alpha.",
      "Beta.",
    ]);

    controller.update({
      scopeKey: "t1:r1",
      text: "**Step 1**\n\nAlpha. Beta.\n\n**Step 2**\n\nGamma finished.",
      active: true,
      reducedMotion: false,
      paused: false,
    });
    expect(controller.getSnapshot()?.blockKey).toBe("t1:r1:0");
    advanceBy(LIVE_THINKING_MIN_DWELL_MS);
    expect(controller.getSnapshot()?.phase).toBe("clearing");
    advanceBy(LIVE_THINKING_CLEAR_MS);
    expect(controller.getSnapshot()?.blockKey).toBe("t1:r1:1");
    expect(controller.getSnapshot()?.phase).toBe("showing");
    controller.dispose();
  });
});

describe("summarizeToolGroup read counts", () => {
  const read = (id: string, filePath: string, offset?: number): WorkLogPresentationEntry => ({
    id,
    createdAt: "2026-11-27T00:00:00.000Z",
    label: "Read",
    tone: "tool",
    itemType: "dynamic_tool",
    toolTitle: "Read",
    toolLifecycleStatus: "completed",
    structuredPayload: {
      id: TurnItemId.make(id),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-11-27T00:00:00.000Z"),
      type: "dynamic_tool",
      toolName: "Read",
      input: offset === undefined ? { file_path: filePath } : { file_path: filePath, offset },
    },
  });

  it("counts a file read in several chunks once, as edits do", () => {
    expect(
      summarizeToolGroup([
        read("a1", "/repo/src/a.ts"),
        read("a2", "/repo/src/a.ts", 200),
        read("b", "/repo/src/b.ts"),
      ]).summary,
    ).toBe("Read 2 files");
  });
});

describe("summarizeToolGroup follow-on clauses", () => {
  const entry = (id: string, itemType: "command_execution" | "file_search", title: string) =>
    ({
      id,
      createdAt: "2026-11-27T00:00:00.000Z",
      label: title,
      tone: "tool",
      itemType,
      toolTitle: title,
      toolLifecycleStatus: "completed",
    }) satisfies WorkLogPresentationEntry;
  const german: Record<string, string> = {
    "Ran 1 command": "1 Befehl ausgeführt",
    "Searched code 1 time": "Code 1-mal durchsucht",
  };
  const resolve: M = (message, options) => {
    const english = mSource(message, options);
    return (german[String(english)] ?? english) as typeof english;
  };
  const entries = [
    entry("cmd", "command_execution", "ls"),
    entry("find", "file_search", "Searched files"),
  ];

  it("keeps German nouns capitalized after the first clause", () => {
    expect(summarizeToolGroup(entries, resolve, "de-DE").summary).toBe(
      "1 Befehl ausgeführt and Code 1-mal durchsucht",
    );
    expect(summarizeToolGroup(entries, resolve).summary).toBe(
      "1 Befehl ausgeführt and code 1-mal durchsucht",
    );
  });
});
