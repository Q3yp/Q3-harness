import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { T } from "gt-react";
import { LockIcon } from "lucide-react";

import { EditableMarkdownSurface } from "../files/EditableMarkdownSurface";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";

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

export function MasterConstitutionSection(props: {
  readonly environmentId: EnvironmentId;
  readonly masterRoot: string | undefined;
  readonly masterThreadRef: ScopedThreadRef;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/65 px-4 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium">
            <LockIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate">
              <T>Master Constitution</T>
            </span>
          </div>
          <div className="mt-0.5 truncate font-mono text-2xs text-muted-foreground">
            {CONSTITUTION_PATH}
          </div>
        </div>
        <span className="shrink-0 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-2xs text-muted-foreground">
          <T>Read-only</T>
        </span>
      </div>

      {props.masterRoot ? (
        <EditableMarkdownSurface
          environmentId={props.environmentId}
          cwd={props.masterRoot}
          relativePath={CONSTITUTION_PATH}
          threadRef={props.masterThreadRef}
          workspaceMutationId={null}
          readOnly
          emptyPlaceholder={<T>Constitution file not found.</T>}
        />
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
          <T>Constitution file not found.</T>
        </div>
      )}
    </div>
  );
}

export function MasterPrinciplesSection(props: {
  readonly environmentId: EnvironmentId;
  readonly masterRoot: string | undefined;
  readonly masterThreadRef: ScopedThreadRef;
  readonly activePath: CorePrincipleRelativePath;
  readonly onSelectPath: (path: CorePrincipleRelativePath) => void;
  readonly onSaved: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/65 px-4 py-2">
        <ToggleGroup
          className="min-w-0"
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
        <span className="hidden shrink-0 font-mono text-2xs text-muted-foreground sm:inline">
          {props.activePath}
        </span>
      </div>

      {props.masterRoot ? (
        <EditableMarkdownSurface
          environmentId={props.environmentId}
          cwd={props.masterRoot}
          relativePath={props.activePath}
          threadRef={props.masterThreadRef}
          workspaceMutationId={null}
          allowEmptyWhenMissing
          emptyPlaceholder={<T>No instructions written yet. Double-click to edit.</T>}
          onSaved={props.onSaved}
        />
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
          <T>No instructions written yet.</T>
        </div>
      )}
    </div>
  );
}
