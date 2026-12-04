import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2GetThreadMessageInput,
  type OrchestrationV2GetThreadMessageResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import ChatMarkdown from "../ChatMarkdown";
import { MarkdownThreadReplyDrawer } from "./MarkdownThreadReplyDrawer";

const HERE = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("master"));

const state = vi.hoisted(() => ({
  metadataReply: null as unknown,
  messageReply: null as unknown,
  messageRequests: [] as Array<OrchestrationV2GetThreadMessageInput>,
  linked: new Map<string, string>(),
  connected: [] as Array<string>,
}));

vi.mock(import("../../state/entities"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useThreadShell: (() => null) as never,
    useThreadRefs: () => [],
    useProject: (ref: { projectId: string } | null) =>
      ref?.projectId === "project-harness"
        ? ({ title: "Q3-harness", workspaceRoot: "/work/q3-harness" } as never)
        : null,
  };
});
vi.mock(import("../../state/environments"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironments: (() => []) as never,
    usePrimaryEnvironment: (() => null) as never,
    useEnvironmentIdentities: () => [
      { environmentId: EnvironmentId.make("environment"), label: "Here" },
      { environmentId: EnvironmentId.make("linked-vm"), label: "Linked VM" },
    ],
    useConnectedEnvironmentIds: () => state.connected as never,
  };
});
vi.mock(import("../../state/peerLinks"), () => ({
  useLinkedEnvironments: ((environmentId: string | null) =>
    environmentId === null ? new Map() : state.linked) as never,
}));
vi.mock(import("../ProjectFavicon"), () => ({
  ProjectFavicon: () => (
    <span role="img" aria-label="Q3-harness project icon">
      Q
    </span>
  ),
}));
vi.mock(import("../ThreadChipHoverCard"), () => ({ ThreadChipHoverCard: () => <span /> }));
vi.mock(import("../contextChipParts"), () => ({
  UnresolvedChip: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock(import("../../state/orchestration"), () => ({
  orchestrationEnvironment: {
    threadLinkMetadata: () => state.metadataReply,
    threadMessage: (target: { readonly input: OrchestrationV2GetThreadMessageInput }) => {
      state.messageRequests.push(target.input);
      return state.messageReply;
    },
  } as never,
}));

function setup() {
  const metadataReply = Atom.make<
    AsyncResult.AsyncResult<Record<string, { title: string; projectId: ProjectId | null }>, string>
  >(
    AsyncResult.success({
      "child-thread": {
        title: "Implement inline thread drawer",
        projectId: ProjectId.make("project-harness"),
      },
    }),
  );
  const messageReply = Atom.make<
    AsyncResult.AsyncResult<OrchestrationV2GetThreadMessageResult, string>
  >(AsyncResult.initial());
  state.metadataReply = metadataReply;
  state.messageReply = messageReply;
  state.messageRequests = [];
  state.linked = new Map();
  state.connected = ["environment"];
  return { metadataReply, messageReply, registry: AtomRegistry.make() };
}

it("stays collapsed by default, fetches on expand, renders markdown, and collapses cleanly", async () => {
  const { messageReply, registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const threadId = ThreadId.make("child-thread");
  const messageId = MessageId.make("msg-42");

  await using screen = await render(
    <RegistryContext value={registry}>
      <ChatMarkdown
        text={`已完成实现。\n\n[完整改动摘要](t3-thread://v2/environment/child-thread?embed=reply&messageId=msg-42)`}
        cwd="/work/master"
        threadRef={HERE}
        environmentId={environmentId}
      />
    </RegistryContext>,
  );

  // Collapsed by default: shows summary title, source thread title, Open thread link, and fetches nothing yet.
  const trigger = screen.getByRole("button", { name: "Expand thread reply: 完整改动摘要" });
  await expect.element(trigger).toBeVisible();
  await expect.element(screen.getByText("Implement inline thread drawer")).toBeVisible();
  expect(state.messageRequests).toHaveLength(0);

  // Clicking "Open thread" navigates directly to the source thread without expanding.
  const openLink = screen.getByRole("link", {
    name: "Open thread: Implement inline thread drawer",
  });
  await expect.element(openLink).toBeVisible();

  // Expand the drawer: triggers on-demand RPC with the pinned messageId and shows loading state.
  await trigger.click();
  expect(state.messageRequests).toEqual([{ threadId, messageId }]);
  await expect.element(screen.getByText("Loading reply…")).toBeVisible();

  // Deliver markdown payload containing headings, code, and a nested embed link (which must degrade to a plain link).
  const now = DateTime.makeUnsafe("2026-12-04T09:30:00.000Z");
  await act(() =>
    registry.set(
      messageReply,
      AsyncResult.success({
        message: {
          threadId,
          threadTitle: "Implement inline thread drawer",
          projectId: ProjectId.make("project-harness"),
          cwd: "/work/q3-harness",
          messageId,
          itemId: null,
          role: "assistant",
          text: [
            "## Verification Summary",
            "",
            "- Added `orchestration.getThreadMessage` RPC",
            "- Nested embed degrades safely: [Nested](t3-thread://v2/environment/child-thread?embed=reply)",
          ].join("\n"),
          createdAt: now,
          updatedAt: now,
        },
      }),
    ),
  );

  await expect.element(screen.getByText("Verification Summary")).toBeVisible();
  await expect.element(screen.getByText("orchestration.getThreadMessage")).toBeVisible();
  // Only the outer drawer exists; the nested embed degraded to a plain thread link chip.
  expect(screen.container.querySelectorAll("[data-thread-reply-drawer]")).toHaveLength(1);
  expect(screen.container.querySelectorAll("p [data-thread-reply-drawer]")).toHaveLength(0);

  // Collapse from the footer button.
  await screen.getByRole("button", { name: "Collapse" }).click();
  await expect
    .element(screen.getByRole("button", { name: "Expand thread reply: 完整改动摘要" }))
    .toBeVisible();
});

it("shows graceful fallback states for RPC errors, unavailable messages, and linked machines", async () => {
  const { messageReply, registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const threadId = ThreadId.make("child-thread");

  await using screen = await render(
    <RegistryContext value={registry}>
      <MarkdownThreadReplyDrawer
        environmentId={environmentId}
        threadRef={HERE}
        link={{
          environmentId,
          threadId,
          embed: { kind: "reply", itemId: TurnItemId.make("item-7") },
        }}
        label="Item summary"
        renderMarkdown={({ text }) => <div>{text}</div>}
      />
    </RegistryContext>,
  );

  await screen.getByRole("button", { name: "Expand thread reply: Item summary" }).click();
  expect(state.messageRequests).toEqual([{ threadId, itemId: TurnItemId.make("item-7") }]);

  await act(() => registry.set(messageReply, AsyncResult.failure(Cause.fail("network error"))));
  await expect.element(screen.getByText("Could not load this thread reply.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();

  await act(() => registry.set(messageReply, AsyncResult.success({ message: null })));
  await expect.element(screen.getByText("The referenced reply is unavailable.")).toBeVisible();
});

it("degrades to a plain thread link chip for inline markdown or linked environments", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  state.linked = new Map([["linked-vm", "fs-17"]]);
  const environmentId = EnvironmentId.make("environment");

  await using screen = await render(
    <RegistryContext value={registry}>
      <ChatMarkdown
        text="[Remote summary](t3-thread://v2/linked-vm/there?embed=reply)"
        cwd="/work/master"
        threadRef={HERE}
        environmentId={environmentId}
      />
    </RegistryContext>,
  );

  expect(screen.container.querySelectorAll("[data-thread-reply-drawer]")).toHaveLength(0);
  await expect
    .element(screen.getByRole("button", { name: "Thread, Remote summary" }))
    .toBeVisible();
});
