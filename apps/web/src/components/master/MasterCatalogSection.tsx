import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MasterSubagentEntry, MasterWorkflowEntry } from "@t3tools/contracts/master";
import { part, plural, T, useGT } from "gt-react";
import { ArrowLeftIcon, CheckIcon, PlusIcon, Trash2Icon } from "lucide-react";

import { EditableMarkdownSurface } from "../files/EditableMarkdownSurface";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";

export type MasterCatalogKind = "subagents" | "workflows";

type CatalogEntry = MasterSubagentEntry | MasterWorkflowEntry;

interface MasterCatalogSectionBaseProps {
  readonly environmentId: EnvironmentId;
  readonly masterRoot: string | undefined;
  readonly masterThreadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly selectedPath: string | null;
  readonly autoEditPath: string | null;
  readonly creating: boolean;
  readonly draftSlug: string;
  readonly saving: boolean;
  readonly onSelectPath: (relativePath: string | null) => void;
  readonly onStartCreate: () => void;
  readonly onChangeDraftSlug: (slug: string) => void;
  readonly onCancelCreate: () => void;
  readonly onSubmitCreate: () => void;
  readonly onDelete: (entry: CatalogEntry) => void;
  readonly onSaved: () => void;
}

type MasterCatalogSectionProps = MasterCatalogSectionBaseProps &
  (
    | {
        readonly kind: "subagents";
        readonly entries: ReadonlyArray<MasterSubagentEntry>;
      }
    | {
        readonly kind: "workflows";
        readonly entries: ReadonlyArray<MasterWorkflowEntry>;
      }
  );

export function MasterCatalogSection(props: MasterCatalogSectionProps) {
  const gt = useGT();
  const isSubagents = props.kind === "subagents";
  const selectedKey = (props.selectedPath ?? "").toLowerCase();
  const activeEntry: CatalogEntry | null =
    props.entries.find((entry) => entry.relativePath.toLowerCase() === selectedKey) ?? null;

  if (props.creating) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/65 px-3 py-1.5">
          <Button variant="ghost-muted" size="xs" onClick={props.onCancelCreate}>
            <ArrowLeftIcon aria-hidden />
            <span>{isSubagents ? <T>All agents</T> : <T>All workflows</T>}</span>
          </Button>
        </div>

        <form
          className="mx-auto flex w-full max-w-md flex-col gap-3 px-6 py-8"
          onSubmit={(event) => {
            event.preventDefault();
            if (props.draftSlug.trim().length > 0 && !props.saving) {
              props.onSubmitCreate();
            }
          }}
        >
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">
              {isSubagents ? <T>Agent slug</T> : <T>Workflow slug</T>}
            </label>
            <Input
              autoFocus
              size="compact"
              font="mono"
              value={props.draftSlug}
              onChange={(event) => props.onChangeDraftSlug(event.target.value)}
              placeholder={isSubagents ? gt`e.g. ui-review` : gt`e.g. release-checklist`}
            />
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              disabled={props.saving}
              onClick={props.onCancelCreate}
            >
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              size="xs"
              disabled={props.saving || props.draftSlug.trim().length === 0}
            >
              <CheckIcon aria-hidden />
              <span>
                <T>Create</T>
              </span>
            </Button>
          </div>
        </form>
      </div>
    );
  }

  if (activeEntry || props.selectedPath !== null) {
    const activeRelativePath = activeEntry?.relativePath ?? props.selectedPath!;

    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-b border-border/65 px-3 py-1.5"
          data-master-catalog-detail-header="true"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Button variant="ghost-muted" size="xs" onClick={() => props.onSelectPath(null)}>
              <ArrowLeftIcon aria-hidden />
              <span>{isSubagents ? <T>All agents</T> : <T>All workflows</T>}</span>
            </Button>
            <span className="truncate font-mono text-2xs text-muted-foreground">
              {activeRelativePath}
            </span>
          </div>

          {activeEntry ? (
            <Button
              variant="ghost-destructive"
              size="icon-xs"
              onClick={() => props.onDelete(activeEntry)}
              aria-label={isSubagents ? gt`Delete custom agent` : gt`Delete workflow`}
            >
              <Trash2Icon aria-hidden />
            </Button>
          ) : null}
        </div>

        {props.masterRoot ? (
          <EditableMarkdownSurface
            environmentId={props.environmentId}
            cwd={props.masterRoot}
            relativePath={activeRelativePath}
            threadRef={props.masterThreadRef}
            workspaceMutationId={props.workspaceMutationId}
            allowEmptyWhenMissing
            initialEditing={props.autoEditPath === activeRelativePath}
            onSaved={props.onSaved}
          />
        ) : null}
      </div>
    );
  }

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="divide-y divide-border/60 px-4 py-2">
        {props.entries.length > 0 ? (
          <>
            <div
              className="flex items-center justify-between gap-2 py-1.5"
              data-master-catalog-list-actions="true"
            >
              <span className="text-xs text-muted-foreground">
                {isSubagents
                  ? gt`${plural(
                      { count: props.entries.length },
                      {
                        one: part`${{ count: props.entries.length }} custom agent`,
                        other: part`${{ count: props.entries.length }} custom agents`,
                      },
                    )}`
                  : gt`${plural(
                      { count: props.entries.length },
                      {
                        one: part`${{ count: props.entries.length }} workflow`,
                        other: part`${{ count: props.entries.length }} workflows`,
                      },
                    )}`}
              </span>

              <Button
                variant="ghost-muted"
                size="icon-xs"
                onClick={props.onStartCreate}
                aria-label={isSubagents ? gt`New custom agent` : gt`New workflow`}
              >
                <PlusIcon aria-hidden />
              </Button>
            </div>

            {props.entries.map((entry) => {
              const secondaryLabel =
                props.kind === "subagents"
                  ? ((entry as MasterSubagentEntry).model ?? entry.slug)
                  : entry.slug;
              return (
                <button
                  key={entry.slug}
                  type="button"
                  onClick={() => props.onSelectPath(entry.relativePath)}
                  className="block w-full cursor-pointer py-3 text-left transition-colors hover:opacity-85"
                >
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="truncate text-sm font-medium text-foreground">
                      {entry.name}
                    </span>
                    <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                      {secondaryLabel}
                    </span>
                  </div>
                  {entry.description ? (
                    <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                      {entry.description}
                    </p>
                  ) : null}
                </button>
              );
            })}
          </>
        ) : (
          <div className="flex flex-col items-center justify-center gap-3 py-10 text-center text-sm text-muted-foreground">
            <span>
              {isSubagents ? (
                <T>No custom agents defined under subagents/ yet.</T>
              ) : (
                <T>No workflows defined under workflows/ yet.</T>
              )}
            </span>
            <Button variant="outline" size="xs" onClick={props.onStartCreate}>
              <PlusIcon aria-hidden />
              <span>{isSubagents ? <T>New custom agent</T> : <T>New workflow</T>}</span>
            </Button>
          </div>
        )}
      </div>
    </ScrollArea>
  );
}
