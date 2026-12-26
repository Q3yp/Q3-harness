import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";
import type { AgentWorkspaceCatalog, AgentWorkspaceName } from "@t3tools/contracts/agentWorkspace";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  MasterCatalogSlug,
  type MasterListCatalogResult,
  type MasterListChangeHistoryResult,
} from "@t3tools/contracts/master";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfigStreamEvent } from "@t3tools/contracts/server";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import {
  createBrowseNavigationCoordinator,
  createFilesystemEnvironmentAtoms,
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
  getFilesystemBrowseTabCompletion,
  resolveFilesystemReadAccess,
} from "./filesystem.ts";

const SPLIT_SCOPES_SERVER = { serverUpdateScope: "environment:maintain" } as const;

describe("filesystem read access", () => {
  it.each([true])(
    "preserves a cached file grant offline with catalog ready=%s",
    (isCatalogReady) => {
      const input = {
        isCatalogReady,
        connection: { phase: "offline", error: null },
        session: { authenticated: true, scopes: [AuthFilesystemReadScope] },
        sessionError: null,
      } as const;
      expect(resolveFilesystemReadAccess(input)).toEqual({
        canReadFiles: true,
        isPending: false,
        error: null,
      });
      expect(
        resolveFilesystemReadAccess({ ...input, sessionError: "The session has expired." }),
      ).toEqual({ canReadFiles: false, isPending: false, error: "The session has expired." });
    },
  );

  it.each([
    { authenticated: true, scopes: [AuthOrchestrationReadScope], auth: SPLIT_SCOPES_SERVER },
    { authenticated: false, scopes: [AuthFilesystemReadScope], auth: SPLIT_SCOPES_SERVER },
  ] as const)("does not infer file access from an ungranted session", (session) => {
    expect(
      resolveFilesystemReadAccess({
        isCatalogReady: true,
        connection: { phase: "connected", error: null },
        session,
        sessionError: null,
      }),
    ).toEqual({ canReadFiles: false, isPending: false, error: null });
  });

  it("falls back to the orchestration grant on a server that predates filesystem:read", () => {
    expect(
      resolveFilesystemReadAccess({
        isCatalogReady: true,
        connection: { phase: "connected", error: null },
        session: { authenticated: true, scopes: [AuthOrchestrationReadScope], auth: {} },
        sessionError: null,
      }),
    ).toEqual({ canReadFiles: true, isPending: false, error: null });
  });
});

describe("filesystem browse model", () => {
  it("derives the browse target and navigation state", () => {
    expect(getFilesystemBrowsePath("~/projects/t3")).toEqual({
      isBrowsing: true,
      directoryPath: "~/projects/",
      filterQuery: "t3",
      parentPath: "~/",
      canBrowseUp: true,
    });
    expect(getFilesystemBrowsePath("D:", "Win32")).toEqual({
      isBrowsing: true,
      directoryPath: "D:\\",
      filterQuery: "",
      parentPath: null,
      canBrowseUp: false,
    });
    expect(getFilesystemBrowsePath("C:\\Users\\test", "MacIntel").isBrowsing).toBe(false);
    expect(getFilesystemBrowsePath("~/projects/", "", false).isBrowsing).toBe(false);
  });

  it("completes Tab like a shell", () => {
    const entry = (name: string) => ({ name, fullPath: `/Users/me/${name}` });
    expect(getFilesystemBrowseTabCompletion([entry("Creations")], "Creation")).toEqual({
      name: "Creations",
      isComplete: true,
    });
    expect(getFilesystemBrowseTabCompletion([entry("OpenSourced"), entry("OpenAI")], "op")).toEqual(
      { name: "Open", isComplete: false },
    );
    expect(getFilesystemBrowseTabCompletion([entry("Open"), entry("Opal")], "Op")).toBeNull();
    expect(getFilesystemBrowseTabCompletion([entry("openAI"), entry("OpenSource")], "o")).toEqual({
      name: "open",
      isComplete: false,
    });
    expect(getFilesystemBrowseTabCompletion([entry("😀one"), entry("😁two")], "")).toBeNull();
    expect(getFilesystemBrowseTabCompletion([entry("ΟΣα"), entry("οσβ")], "ο")).toBeNull();
    expect(getFilesystemBrowseTabCompletion([entry("İfoo"), entry("İfar")], "i\u0307")).toEqual({
      name: "İf",
      isComplete: false,
    });
    expect(getFilesystemBrowseTabCompletion([entry("😀one"), entry("😀other")], "😀")).toEqual({
      name: "😀o",
      isComplete: false,
    });
    expect(getFilesystemBrowseTabCompletion([], "x")).toBeNull();
    // The list also shows substring and fuzzy matches; Tab completes only the typed name.
    expect(getFilesystemBrowseTabCompletion([entry("t3code"), entry("my-t3code")], "t3")).toEqual({
      name: "t3code",
      isComplete: true,
    });
    expect(
      getFilesystemBrowseTabCompletion(
        [entry("OpenSourced"), entry("OpenAI"), entry("reopen"), entry("photos")],
        "op",
      ),
    ).toEqual({ name: "Open", isComplete: false });
    expect(getFilesystemBrowseTabCompletion([entry("t3code")], "tcd")).toBeNull();
    // A decomposed and a composed name share their composed prefix.
    expect(
      getFilesystemBrowseTabCompletion([entry("e\u0301clair"), entry("\u00e9cole")], "\u00e9"),
    ).toEqual({ name: "\u00e9c", isComplete: false });
    // Names that already share a raw prefix keep their own spelling.
    expect(getFilesystemBrowseTabCompletion([entry("e\u0301"), entry("e\u0301cole")], "e")).toEqual(
      { name: "e\u0301", isComplete: false },
    );
    // Names that differ only in normalization are two folders on Linux; Tab never picks one.
    expect(
      getFilesystemBrowseTabCompletion([entry("e\u0301"), entry("\u00e9")], "\u00e9"),
    ).toBeNull();
    // The composed comparison must still extend what was typed.
    expect(
      getFilesystemBrowseTabCompletion([entry("e\u0301\u0323a"), entry("e\u0323\u0301b")], "e"),
    ).toBeNull();
    // A decomposed raw prefix that only respells the composed query is not a completion.
    expect(
      getFilesystemBrowseTabCompletion([entry("E\u0301"), entry("e\u0301a")], "\u00e9"),
    ).toBeNull();
    // The shared prefix never ends inside a flag or a joined emoji.
    expect(
      getFilesystemBrowseTabCompletion(
        [entry("\u{1f1fa}\u{1f1f8} docs"), entry("\u{1f1fa}\u{1f1e6} docs")],
        "",
      ),
    ).toBeNull();
    expect(
      getFilesystemBrowseTabCompletion(
        [entry("\u{1f469}\u200d\u{1f4bb} work"), entry("\u{1f469}\u200d\u{1f52c} lab")],
        "",
      ),
    ).toBeNull();
    expect(
      getFilesystemBrowseTabCompletion(
        [entry("\u{1f1fa}\u{1f1f8} a"), entry("\u{1f1fa}\u{1f1f8} b")],
        "",
      ),
    ).toEqual({
      name: "\u{1f1fa}\u{1f1f8} ",
      isComplete: false,
    });
    // Accents fold like the visible list, but a name spelled as typed wins.
    expect(getFilesystemBrowseTabCompletion([entry("Café")], "cafe")).toEqual({
      name: "Café",
      isComplete: true,
    });
    expect(
      getFilesystemBrowseTabCompletion([entry("Café-a"), entry("Cafe\u0301-b")], "cafe"),
    ).toEqual({
      name: "Café-",
      isComplete: false,
    });
    expect(getFilesystemBrowseTabCompletion([entry("cafe-old"), entry("Café")], "cafe")).toEqual({
      name: "cafe-old",
      isComplete: true,
    });
  });
});

describe("browse navigation", () => {
  it("only commits the latest valid navigation", async () => {
    const navigation = createBrowseNavigationCoordinator();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const commits: string[] = [];
    const commit = (name: string) => () => commits.push(name);
    const firstRun = navigation.run(() => first.promise, commit("first"));
    const secondRun = navigation.run(() => second.promise, commit("second"));

    second.resolve();
    await expect(secondRun).resolves.toBe(true);
    first.resolve();
    await expect(firstRun).resolves.toBe(false);

    const invalidated = Promise.withResolvers<void>();
    const invalidatedRun = navigation.run(() => invalidated.promise, commit("stale"));
    navigation.invalidate();
    invalidated.resolve();

    await expect(invalidatedRun).resolves.toBe(false);
    expect(commits).toEqual(["second"]);
  });
});

describe("browse entry filtering", () => {
  const entries = ["my-t3code", "t3code", "cotton", "T3Code-old", ".t3", "docs"].map((name) => ({
    name,
    fullPath: `~/code/${name}`,
  }));
  const names = (query: string) =>
    filterFilesystemBrowseEntries(entries, query).visibleEntries.map((entry) => entry.name);

  it("matches substrings and subsequences, best match first", () => {
    expect(names("code")).toEqual(["t3code", "T3Code-old", "my-t3code"]);
    expect(names("t3c")).toEqual(["t3code", "T3Code-old", "my-t3code"]);
    expect(names("tcd")).toEqual(["t3code", "T3Code-old", "my-t3code"]);
    expect(names("xyz")).toEqual([]);
  });

  it("matches across NFD and NFC spellings of a name", () => {
    const decomposed = [{ name: "Cafe\u0301", fullPath: "~/Cafe\u0301" }];
    const composed = [{ name: "Caf\u00e9", fullPath: "~/Caf\u00e9" }];
    expect(filterFilesystemBrowseEntries(decomposed, "caf\u00e9").visibleEntries).toEqual(
      decomposed,
    );
    expect(filterFilesystemBrowseEntries(composed, "cafe\u0301").visibleEntries).toEqual(composed);
  });
});

describe("listAgentWorkspaces reactivity", () => {
  const WORKSPACE_ENV = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("workspace-reactivity-env"),
    label: "Workspace reactivity env",
    httpBaseUrl: "https://workspace-reactivity.example.test",
    wsBaseUrl: "wss://workspace-reactivity.example.test",
  });

  const CONNECTED_STATE: SupervisorConnectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
  };

  effectIt.effect(
    "refetches listAgentWorkspaces on agentWorkspacesUpdated and revalidates transient mountScopes independently",
    () =>
      Effect.gen(function* () {
        let listCalls = 0;
        const listCompleted = yield* Queue.unbounded<number>();
        let currentCatalog: AgentWorkspaceCatalog = {
          workspaces: [
            {
              name: "coding" as AgentWorkspaceName,
              description: "Coding workspace",
              path: "/workspaces/coding",
            },
          ],
          errors: [],
        };
        const configEvents = yield* PubSub.unbounded<ServerConfigStreamEvent>();
        const configSubscribed = yield* Deferred.make<void>();
        const rpcSession = {
          client: {
            [WS_METHODS.agentWorkspacesList]: () =>
              Effect.sync(() => {
                listCalls += 1;
                Queue.offerUnsafe(listCompleted, listCalls);
                return currentCatalog;
              }),
          },
          subscribeServerConfig: () =>
            Stream.unwrap(
              PubSub.subscribe(configEvents).pipe(
                Effect.tap(() => Deferred.succeed(configSubscribed, undefined)),
                Effect.map(Stream.fromSubscription),
              ),
            ),
        } as unknown as RpcSession.RpcSession;

        const supervisorState = yield* SubscriptionRef.make(CONNECTED_STATE);
        const supervisorSession = yield* SubscriptionRef.make(Option.some(rpcSession));
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: WORKSPACE_ENV,
          state: supervisorState,
          session: supervisorSession,
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);

        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          _environmentId,
          effect,
        ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          _environmentId,
          stream,
        ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
          stateChanges: () => SubscriptionRef.changes(supervisorState),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        );
        const filesystem = createFilesystemEnvironmentAtoms(runtime);
        const registry = AtomRegistry.make({
          scheduleTask: (task) => {
            let cancelled = false;
            queueMicrotask(() => {
              if (!cancelled) task();
            });
            return () => {
              cancelled = true;
            };
          },
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        // Sidebar mounts the default un-scoped atom and stays permanently mounted.
        const sidebarAtom = filesystem.listAgentWorkspaces({
          environmentId: WORKSPACE_ENV.environmentId,
          input: {},
        });
        const unmountSidebar = registry.mount(sidebarAtom);
        yield* Effect.addFinalizer(() => Effect.sync(() => unmountSidebar()));

        expect(yield* Queue.take(listCompleted)).toBe(1);
        yield* Deferred.await(configSubscribed);
        const initial = yield* AtomRegistry.getResult(registry, sidebarAtom, {
          suspendOnWaiting: true,
        });
        expect(initial.workspaces.map((workspace) => workspace.name)).toEqual(["coding"]);
        expect(listCalls).toBe(1);

        // 1. Server pushes agentWorkspacesUpdated -> mounted readers refetch immediately.
        currentCatalog = {
          workspaces: [
            ...currentCatalog.workspaces,
            {
              name: "writing" as AgentWorkspaceName,
              description: "Writing workspace",
              path: "/workspaces/writing",
            },
          ],
          errors: [],
        };
        yield* PubSub.publish(configEvents, {
          version: 1,
          type: "agentWorkspacesUpdated",
        });
        expect(yield* Queue.take(listCompleted)).toBe(2);

        const afterPush = yield* AtomRegistry.getResult(registry, sidebarAtom, {
          suspendOnWaiting: true,
        });
        expect(afterPush.workspaces.map((workspace) => workspace.name)).toEqual([
          "coding",
          "writing",
        ]);
        expect(listCalls).toBe(2);

        // 2. External disk edit without a push: mounting a transient mountScope revalidates
        //    independently while Sidebar remains mounted, updating both readers.
        currentCatalog = {
          workspaces: [
            ...currentCatalog.workspaces,
            {
              name: "research" as AgentWorkspaceName,
              description: "Research workspace",
              path: "/workspaces/research",
            },
          ],
          errors: [],
        };
        const pickerAtom = filesystem.listAgentWorkspaces(
          {
            environmentId: WORKSPACE_ENV.environmentId,
            input: {},
          },
          "draft-hero",
        );
        const unmountPicker = registry.mount(pickerAtom);
        yield* Effect.addFinalizer(() => Effect.sync(() => unmountPicker()));
        expect(yield* Queue.take(listCompleted)).toBe(3);

        const afterPickerMount = yield* AtomRegistry.getResult(registry, pickerAtom, {
          suspendOnWaiting: true,
        });
        expect(afterPickerMount.workspaces.map((workspace) => workspace.name)).toEqual([
          "coding",
          "writing",
          "research",
        ]);
        expect(
          (yield* AtomRegistry.getResult(registry, sidebarAtom, {
            suspendOnWaiting: true,
          })).workspaces.map((workspace) => workspace.name),
        ).toEqual(["coding", "writing", "research"]);
        expect(listCalls).toBe(3);
      }),
  );

  effectIt.effect(
    "refetches listMasterCatalog and listMasterChangeHistory on masterStateUpdated and revalidates transient mountScopes independently",
    () =>
      Effect.gen(function* () {
        let catalogCalls = 0;
        let historyCalls = 0;
        const catalogCompleted = yield* Queue.unbounded<number>();
        const historyCompleted = yield* Queue.unbounded<number>();
        let currentCatalog: MasterListCatalogResult = {
          subagents: [],
          workflows: [],
        };
        let currentHistory: MasterListChangeHistoryResult = {
          entries: [],
        };
        const configEvents = yield* PubSub.unbounded<ServerConfigStreamEvent>();
        const configSubscribed = yield* Deferred.make<void>();
        const rpcSession = {
          client: {
            [WS_METHODS.masterListCatalog]: () =>
              Effect.sync(() => {
                catalogCalls += 1;
                Queue.offerUnsafe(catalogCompleted, catalogCalls);
                return currentCatalog;
              }),
            [WS_METHODS.masterListChangeHistory]: () =>
              Effect.sync(() => {
                historyCalls += 1;
                Queue.offerUnsafe(historyCompleted, historyCalls);
                return currentHistory;
              }),
          },
          subscribeServerConfig: () =>
            Stream.unwrap(
              PubSub.subscribe(configEvents).pipe(
                Effect.tap(() => Deferred.succeed(configSubscribed, undefined)),
                Effect.map(Stream.fromSubscription),
              ),
            ),
        } as unknown as RpcSession.RpcSession;

        const supervisorState = yield* SubscriptionRef.make(CONNECTED_STATE);
        const supervisorSession = yield* SubscriptionRef.make(Option.some(rpcSession));
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: WORKSPACE_ENV,
          state: supervisorState,
          session: supervisorSession,
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);

        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          _environmentId,
          effect,
        ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          _environmentId,
          stream,
        ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
          stateChanges: () => SubscriptionRef.changes(supervisorState),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        );
        const filesystem = createFilesystemEnvironmentAtoms(runtime);
        const registry = AtomRegistry.make({
          scheduleTask: (task) => {
            let cancelled = false;
            queueMicrotask(() => {
              if (!cancelled) task();
            });
            return () => {
              cancelled = true;
            };
          },
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        // MasterDetailsCards mounts the default un-scoped atoms and stays mounted while chatting.
        const detailsCatalogAtom = filesystem.listMasterCatalog({
          environmentId: WORKSPACE_ENV.environmentId,
          input: {},
        });
        const detailsHistoryAtom = filesystem.listMasterChangeHistory({
          environmentId: WORKSPACE_ENV.environmentId,
          input: { limit: 100 },
        });
        const unmountCatalog = registry.mount(detailsCatalogAtom);
        const unmountHistory = registry.mount(detailsHistoryAtom);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unmountCatalog();
            unmountHistory();
          }),
        );

        expect(yield* Queue.take(catalogCompleted)).toBe(1);
        expect(yield* Queue.take(historyCompleted)).toBe(1);
        yield* Deferred.await(configSubscribed);
        expect(
          (yield* AtomRegistry.getResult(registry, detailsCatalogAtom, {
            suspendOnWaiting: true,
          })).subagents,
        ).toEqual([]);
        expect(
          (yield* AtomRegistry.getResult(registry, detailsHistoryAtom, {
            suspendOnWaiting: true,
          })).entries,
        ).toEqual([]);
        const revisionBeforePush = registry.get(
          filesystem.masterStateRevision(WORKSPACE_ENV.environmentId),
        );

        // 1. Server pushes masterStateUpdated -> mounted catalog & history readers refetch immediately.
        currentCatalog = {
          subagents: [
            {
              slug: MasterCatalogSlug.make("browser-qa"),
              relativePath: TrimmedNonEmptyString.make("subagents/browser-qa.md"),
              name: TrimmedNonEmptyString.make("Browser QA"),
              description: "Browser QA agent",
              body: "Check UI",
            },
          ],
          workflows: [
            {
              slug: MasterCatalogSlug.make("release"),
              relativePath: TrimmedNonEmptyString.make("workflows/release.md"),
              name: TrimmedNonEmptyString.make("Release"),
              description: "Release flow",
              body: "1. Ship",
            },
          ],
        };
        currentHistory = {
          entries: [
            {
              id: TrimmedNonEmptyString.make("turn:1"),
              kind: "turn",
              createdAt: IsoDateTime.make("2026-04-12T10:00:00.000Z"),
              files: [
                {
                  path: TrimmedNonEmptyString.make("subagents/browser-qa.md"),
                  status: "added",
                  additions: NonNegativeInt.make(4),
                  deletions: NonNegativeInt.make(0),
                  patch: "+# Browser QA",
                },
              ],
            },
          ],
        };
        yield* PubSub.publish(configEvents, {
          version: 1,
          type: "masterStateUpdated",
        });
        expect(yield* Queue.take(catalogCompleted)).toBe(2);
        expect(yield* Queue.take(historyCompleted)).toBe(2);

        const afterPushCatalog = yield* AtomRegistry.getResult(registry, detailsCatalogAtom, {
          suspendOnWaiting: true,
        });
        expect(afterPushCatalog.subagents.map((entry) => entry.slug)).toEqual(["browser-qa"]);
        expect(afterPushCatalog.workflows.map((entry) => entry.slug)).toEqual(["release"]);
        const afterPushHistory = yield* AtomRegistry.getResult(registry, detailsHistoryAtom, {
          suspendOnWaiting: true,
        });
        expect(afterPushHistory.entries.map((entry) => entry.id)).toEqual(["turn:1"]);
        expect(registry.get(filesystem.masterStateRevision(WORKSPACE_ENV.environmentId))).toBe(
          revisionBeforePush + 1,
        );

        // 2. External disk edit without a push: mounting MasterBrainPanel's mountScope revalidates
        //    independently while MasterDetailsCards stays mounted, updating both readers.
        currentCatalog = {
          subagents: [],
          workflows: currentCatalog.workflows,
        };
        const brainCatalogAtom = filesystem.listMasterCatalog(
          {
            environmentId: WORKSPACE_ENV.environmentId,
            input: {},
          },
          "master-brain",
        );
        const unmountBrain = registry.mount(brainCatalogAtom);
        yield* Effect.addFinalizer(() => Effect.sync(() => unmountBrain()));
        expect(yield* Queue.take(catalogCompleted)).toBe(3);

        expect(
          (yield* AtomRegistry.getResult(registry, brainCatalogAtom, {
            suspendOnWaiting: true,
          })).subagents,
        ).toEqual([]);
        expect(
          (yield* AtomRegistry.getResult(registry, detailsCatalogAtom, {
            suspendOnWaiting: true,
          })).subagents,
        ).toEqual([]);
        expect(catalogCalls).toBe(3);
        expect(historyCalls).toBe(2);
      }),
  );
});
