import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";
import { ArrowLeftIcon, FileDiffIcon } from "lucide-react";
import type { ReactNode } from "react";

import { EditableMarkdownSurface } from "../files/EditableMarkdownSurface";
import { Button } from "../ui/button";

export const MEMORY_FILE_PATH = "MEMORY.md";

export function MasterMemoriesSection(props: {
  readonly environmentId: EnvironmentId;
  readonly masterRoot: string | undefined;
  readonly masterThreadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly selectedPath: string | null;
  readonly showingDiff: boolean;
  readonly hasDiff: boolean;
  readonly hasUnreadDiff: boolean;
  readonly diffContent?: ReactNode;
  readonly onSelectPath: (relativePath: string | null) => void;
  readonly onToggleDiff: () => void;
  readonly onSaved: () => void;
}) {
  const activeRelativePath = props.selectedPath ?? MEMORY_FILE_PATH;
  const isViewingAlternatePath =
    !props.showingDiff && activeRelativePath.toLowerCase() !== MEMORY_FILE_PATH.toLowerCase();

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        className="flex shrink-0 items-center justify-between gap-2 border-b border-border/65 px-3 py-1.5"
        data-master-memory-header="true"
      >
        <div className="flex min-w-0 items-center gap-2">
          {isViewingAlternatePath ? (
            <Button variant="ghost-muted" size="xs" onClick={() => props.onSelectPath(null)}>
              <ArrowLeftIcon aria-hidden />
              <span className="font-mono">{MEMORY_FILE_PATH}</span>
            </Button>
          ) : null}
          <span className="truncate font-mono text-xs font-medium text-foreground">
            {props.showingDiff ? MEMORY_FILE_PATH : activeRelativePath}
          </span>
        </div>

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
          relativePath={activeRelativePath}
          threadRef={props.masterThreadRef}
          workspaceMutationId={props.workspaceMutationId}
          allowEmptyWhenMissing
          emptyPlaceholder={<T>No memory written yet. Double-click to edit.</T>}
          onSaved={props.onSaved}
        />
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
          <T>No memory written yet.</T>
        </div>
      )}
    </div>
  );
}
