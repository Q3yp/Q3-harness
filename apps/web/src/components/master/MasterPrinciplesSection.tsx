import type { ScopedThreadRef } from "@t3tools/contracts";
import { T } from "gt-react";
import { LockIcon, PencilIcon } from "lucide-react";

import ChatMarkdown from "../ChatMarkdown";
import { FileMarkdownPreview } from "../files/FileMarkdownPreview";
import { Button } from "../ui/button";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { MasterMarkdownEditor } from "./MasterMarkdownEditor";

export type CorePrincipleRelativePath = "AGENT.md" | "USER.md" | "SOUL.md";

interface CorePrincipleSpec {
  readonly id: "agent" | "user" | "soul";
  readonly relativePath: CorePrincipleRelativePath;
}

export const CORE_PRINCIPLES: ReadonlyArray<CorePrincipleSpec> = [
  { id: "agent", relativePath: "AGENT.md" },
  { id: "user", relativePath: "USER.md" },
  { id: "soul", relativePath: "SOUL.md" },
];

export const CONSTITUTION_PATH = "constitution/CONSTITUTION.md";

function principleLabel(id: CorePrincipleSpec["id"]) {
  switch (id) {
    case "agent":
      return <T>Judgment principles</T>;
    case "user":
      return <T>Collaboration preferences</T>;
    case "soul":
      return <T>Tone & style</T>;
  }
}

function MasterReadOnlyMarkdown(props: {
  readonly masterRoot: string | undefined;
  readonly masterThreadRef: ScopedThreadRef;
  readonly relativePath: string;
  readonly text: string;
}) {
  if (props.masterRoot) {
    return (
      <FileMarkdownPreview
        cwd={props.masterRoot}
        relativePath={props.relativePath}
        text={props.text}
        threadRef={props.masterThreadRef}
        workspaceMutationId={null}
        className="text-sm leading-relaxed"
      />
    );
  }
  return (
    <div className="text-sm leading-relaxed">
      <ChatMarkdown text={props.text} cwd={props.masterRoot} />
    </div>
  );
}

export function MasterConstitutionSection(props: {
  readonly masterRoot: string | undefined;
  readonly masterThreadRef: ScopedThreadRef;
  readonly contents: string;
}) {
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2 border-b border-border/65 pb-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium">
            <LockIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span>
              <T>Master Constitution</T>
            </span>
          </div>
          <div className="mt-0.5 font-mono text-2xs text-muted-foreground">{CONSTITUTION_PATH}</div>
        </div>
        <span className="shrink-0 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-2xs text-muted-foreground">
          <T>Read-only</T>
        </span>
      </div>
      {props.contents.trim().length > 0 ? (
        <MasterReadOnlyMarkdown
          masterRoot={props.masterRoot}
          masterThreadRef={props.masterThreadRef}
          relativePath={CONSTITUTION_PATH}
          text={props.contents}
        />
      ) : (
        <div className="py-8 text-sm text-muted-foreground">
          <T>Constitution file not found.</T>
        </div>
      )}
    </div>
  );
}

export function MasterPrinciplesSection(props: {
  readonly masterRoot: string | undefined;
  readonly masterThreadRef: ScopedThreadRef;
  readonly contentsByPath: Readonly<Record<string, string>>;
  readonly activePath: CorePrincipleRelativePath;
  readonly editing: boolean;
  readonly draft: string;
  readonly saving: boolean;
  readonly onSelectPath: (path: CorePrincipleRelativePath) => void;
  readonly onStartEdit: () => void;
  readonly onChangeDraft: (draft: string) => void;
  readonly onCancelEdit: () => void;
  readonly onSaveEdit: () => void;
}) {
  const currentContents = props.contentsByPath[props.activePath] ?? "";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/65 pb-3">
        <ToggleGroup
          className="max-w-full flex-wrap"
          value={[props.activePath]}
          onValueChange={(values) => {
            const next = values[0];
            if (next === "AGENT.md" || next === "USER.md" || next === "SOUL.md") {
              props.onSelectPath(next);
            }
          }}
        >
          {CORE_PRINCIPLES.map((spec) => (
            <ToggleGroupItem key={spec.relativePath} value={spec.relativePath}>
              {principleLabel(spec.id)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>

        {!props.editing ? (
          <Button variant="outline" size="xs" onClick={props.onStartEdit}>
            <PencilIcon aria-hidden />
            <span>
              <T>Edit</T>
            </span>
          </Button>
        ) : null}
      </div>

      {props.editing ? (
        <MasterMarkdownEditor
          pathLabel={props.activePath}
          rows={18}
          value={props.draft}
          saving={props.saving}
          onChange={props.onChangeDraft}
          onCancel={props.onCancelEdit}
          onSubmit={props.onSaveEdit}
        />
      ) : (
        <div className="space-y-3">
          <div className="font-mono text-2xs text-muted-foreground">{props.activePath}</div>
          {currentContents.trim().length > 0 ? (
            <MasterReadOnlyMarkdown
              masterRoot={props.masterRoot}
              masterThreadRef={props.masterThreadRef}
              relativePath={props.activePath}
              text={currentContents}
            />
          ) : (
            <div className="py-8 text-sm text-muted-foreground">
              <T>No instructions written yet.</T>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
