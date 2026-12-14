import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { FileDiffIcon } from "lucide-react";
import type { ReactNode } from "react";

import { EditableMarkdownSurface } from "../files/EditableMarkdownSurface";
import { Button } from "../ui/button";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";

export type CorePrincipleRelativePath = "SOUL.md" | "AGENT.md" | "USER.md";

interface CorePrincipleSpec {
  readonly id: "soul" | "agent" | "user";
  readonly relativePath: CorePrincipleRelativePath;
}

export const CORE_PRINCIPLES: ReadonlyArray<CorePrincipleSpec> = [
  { id: "soul", relativePath: "SOUL.md" },
  { id: "agent", relativePath: "AGENT.md" },
  { id: "user", relativePath: "USER.md" },
];

export const CONSTITUTION_PATH = "constitution/CONSTITUTION.md";

export function MasterConstitutionSection(props: {
  readonly environmentId: EnvironmentId;
  readonly masterRoot: string | undefined;
  readonly masterThreadRef: ScopedThreadRef;
  readonly onSaved: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {props.masterRoot ? (
        <EditableMarkdownSurface
          environmentId={props.environmentId}
          cwd={props.masterRoot}
          relativePath={CONSTITUTION_PATH}
          threadRef={props.masterThreadRef}
          workspaceMutationId={null}
          emptyPlaceholder={<T>Constitution file not found.</T>}
          onSaved={props.onSaved}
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
  readonly showingDiff: boolean;
  readonly hasDiff: boolean;
  readonly hasUnreadDiff: boolean;
  readonly diffContent?: ReactNode;
  readonly onSelectPath: (path: CorePrincipleRelativePath) => void;
  readonly onToggleDiff: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const principleTitles: Record<CorePrincipleSpec["id"], string> = {
    soul: gt`Identity & worldview`,
    agent: gt`Behavior principles`,
    user: gt`User preferences`,
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        className="flex shrink-0 items-center justify-between gap-2 border-b border-border/65 px-3 py-1.5"
        data-master-principles-switcher="true"
      >
        <ToggleGroup
          className="min-w-0"
          value={props.showingDiff ? [] : [props.activePath]}
          onValueChange={(values) => {
            const next = values[0];
            if (next === "SOUL.md" || next === "AGENT.md" || next === "USER.md") {
              props.onSelectPath(next);
            }
          }}
        >
          {CORE_PRINCIPLES.map((spec) => (
            <ToggleGroupItem
              key={spec.relativePath}
              value={spec.relativePath}
              title={principleTitles[spec.id]}
            >
              {spec.relativePath}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>

        {props.hasDiff ? (
          <Button
            variant={props.showingDiff ? "secondary" : "ghost-muted"}
            size="xs"
            aria-pressed={props.showingDiff}
            onClick={props.onToggleDiff}
          >
            <span className="relative inline-flex">
              <FileDiffIcon aria-hidden />
              {props.hasUnreadDiff && !props.showingDiff ? (
                <span
                  aria-hidden
                  className="pointer-events-none absolute -top-0.5 -right-1 size-1.5 rounded-full bg-foreground/45 ring-2 ring-background"
                />
              ) : null}
            </span>
            <span>
              <T>Diff</T>
            </span>
          </Button>
        ) : null}
      </div>

      {props.showingDiff ? (
        props.diffContent
      ) : props.masterRoot ? (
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
