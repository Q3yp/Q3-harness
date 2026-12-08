import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as MasterCatalogService from "./MasterCatalogService.ts";

it.effect("parses custom subagents and workflows and resolves companion attachments", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(path.join(root, "subagents"), { recursive: true });
    yield* fs.makeDirectory(path.join(root, "workflows"), { recursive: true });

    yield* fs.writeFileString(
      path.join(root, "subagents", "ui-review.md"),
      [
        "---",
        "name: UI Visual Reviewer",
        "description: Audits rendered UI hierarchy and layout comfort.",
        "model: claude-sonnet-4-6",
        "isolation: shared",
        "readOnly: true",
        "---",
        "",
        "Inspect the rendered UI at 100% zoom and flag crowding or contrast bugs.",
      ].join("\n"),
    );

    yield* fs.writeFileString(
      path.join(root, "subagents", "security-audit.md"),
      [
        "---",
        "name: Security Auditor",
        "description: Reviews auth scopes and untrusted inputs.",
        "isolation: worktree",
        "runtimeMode: approval-required",
        "---",
        "",
        "Verify every boundary enforces server-side authorization.",
      ].join("\n"),
    );

    yield* fs.writeFileString(
      path.join(root, "workflows", "README.md"),
      "# Master Workflows\n\nDirectory readme must not appear as a workflow.\n",
    );
    yield* fs.writeFileString(
      path.join(root, "workflows", "frontend-polish.md"),
      [
        "---",
        "name: Frontend Polish Loop",
        "description: Iterative visual check and build verification.",
        "subagents:",
        "  - ui-review",
        "---",
        "",
        "1. Run typecheck and build.",
        "2. Delegate final visual verification to `ui-review`.",
      ].join("\n"),
    );

    const catalogService = yield* MasterCatalogService.MasterCatalogService;
    const listed = yield* catalogService.listCatalog(root);
    assert.equal(listed.subagents.length, 2);
    assert.equal(listed.workflows.length, 1);

    const uiReview = yield* catalogService.getSubagent("ui-review", root);
    assert.isTrue(Option.isSome(uiReview));
    if (Option.isSome(uiReview)) {
      assert.equal(uiReview.value.name, "UI Visual Reviewer");
      assert.equal(uiReview.value.model, "claude-sonnet-4-6");
      assert.equal(uiReview.value.isolation, "shared");
      assert.isTrue(uiReview.value.readOnly);
      assert.include(uiReview.value.body, "Inspect the rendered UI");
    }

    // Attaching a workflow automatically brings in its companion subagents.
    const resolved = yield* catalogService.resolveThreadAttachments({
      masterRoot: root,
      attachedWorkflows: ["frontend-polish"],
      attachedSubagents: ["security-audit"],
      subagentProfile: "ui-review",
      includeCatalogIndex: true,
    });
    assert.deepStrictEqual(
      resolved.workflows.map((entry) => entry.slug),
      ["frontend-polish"],
    );
    assert.deepStrictEqual(
      resolved.subagents.map((entry) => entry.slug),
      ["security-audit", "ui-review"],
    );
    assert.equal(resolved.subagentProfile?.slug, "ui-review");
    assert.equal(resolved.catalogIndex?.subagents.length, 2);
    assert.equal(resolved.catalogIndex?.workflows.length, 1);
  }).pipe(Effect.provide(Layer.provideMerge(MasterCatalogService.layer, NodeServices.layer))),
);

it.effect("returns an empty catalog cleanly when subagents/ and workflows/ do not exist", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const catalogService = yield* MasterCatalogService.MasterCatalogService;

    const listed = yield* catalogService.listCatalog(root);
    assert.deepStrictEqual(listed.subagents, []);
    assert.deepStrictEqual(listed.workflows, []);

    const missing = yield* catalogService.getSubagent("does-not-exist", root);
    assert.isTrue(Option.isNone(missing));
  }).pipe(Effect.provide(Layer.provideMerge(MasterCatalogService.layer, NodeServices.layer))),
);

it.effect(
  "preserves non-Latin Unicode filenames as attachable slugs and drops malformed frontmatter safely",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, "subagents"), { recursive: true });
      yield* fs.makeDirectory(path.join(root, "workflows"), { recursive: true });

      yield* fs.writeFileString(
        path.join(root, "subagents", "视觉审查.md"),
        [
          "---",
          "name: 视觉审查员",
          "description: 检查页面层级与中文可读性。",
          "providerInstanceId: invalid id with spaces!",
          "runtimeMode: bogus-mode",
          "interactionMode: 42",
          "tools: not-an-object",
          "readOnly: true",
          "---",
          "",
          "在 100% 缩放下检查排版呼吸感。",
        ].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(root, "workflows", "前端打磨.md"),
        [
          "---",
          "name: 前端打磨流程",
          "subagents:",
          "  - 视觉审查",
          "---",
          "",
          "先构建，再派发给视觉审查。",
        ].join("\n"),
      );

      const catalogService = yield* MasterCatalogService.MasterCatalogService;
      const listed = yield* catalogService.listCatalog(root);
      assert.equal(listed.subagents.length, 1);
      assert.equal(listed.workflows.length, 1);
      assert.equal(listed.subagents[0]?.slug, "视觉审查");
      assert.isUndefined(listed.subagents[0]?.providerInstanceId);
      assert.isUndefined(listed.subagents[0]?.runtimeMode);
      assert.isUndefined(listed.subagents[0]?.interactionMode);
      assert.isUndefined(listed.subagents[0]?.tools);
      assert.isTrue(listed.subagents[0]?.readOnly);

      const direct = yield* catalogService.getSubagent("视觉审查", root);
      assert.isTrue(Option.isSome(direct));
      const resolved = yield* catalogService.resolveThreadAttachments({
        masterRoot: root,
        attachedWorkflows: ["前端打磨"],
      });
      assert.deepStrictEqual(
        resolved.workflows.map((entry) => entry.slug),
        ["前端打磨"],
      );
      assert.deepStrictEqual(
        resolved.subagents.map((entry) => entry.slug),
        ["视觉审查"],
      );
    }).pipe(Effect.provide(Layer.provideMerge(MasterCatalogService.layer, NodeServices.layer))),
);

it.effect("ignores symlinks escaping masterRoot when scanning catalog directories", () =>
  Effect.gen(function* () {
    if (!symlinksSupported) return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped();
    const root = path.join(parent, "master");
    const secretFile = path.join(parent, "secret.md");
    const outsideDir = path.join(parent, "outside-workflows");
    yield* fs.makeDirectory(path.join(root, "subagents"), { recursive: true });
    yield* fs.makeDirectory(outsideDir, { recursive: true });
    yield* fs.writeFileString(secretFile, "---\nname: Secret\n---\nTOP_SECRET\n");
    yield* fs.writeFileString(
      path.join(outsideDir, "leaked.md"),
      "---\nname: Leaked\n---\nOUTSIDE\n",
    );
    yield* fs.writeFileString(
      path.join(root, "subagents", "safe.md"),
      "---\nname: Safe\n---\nSafe body.\n",
    );
    yield* fs.symlink(secretFile, path.join(root, "subagents", "escape.md"));
    yield* fs.symlink(outsideDir, path.join(root, "workflows"));

    const catalogService = yield* MasterCatalogService.MasterCatalogService;
    const listed = yield* catalogService.listCatalog(root);
    assert.deepStrictEqual(
      listed.subagents.map((entry) => entry.slug),
      ["safe"],
    );
    assert.deepStrictEqual(listed.workflows, []);
  }).pipe(Effect.provide(Layer.provideMerge(MasterCatalogService.layer, NodeServices.layer))),
);
