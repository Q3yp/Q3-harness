import type {
  EnvironmentId,
  MasterSubagentEntry,
  MasterWorkflowEntry,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ArrowLeftIcon, BotIcon, CheckIcon, Trash2Icon, WorkflowIcon } from "lucide-react";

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
  readonly selectedPath: string | null;
  readonly autoEditPath: string | null;
  readonly creating: boolean;
  readonly draftSlug: string;
  readonly saving: boolean;
  readonly onSelectPath: (relativePath: string | null) => void;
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
  const activeSubagent =
    props.kind === "subagents"
      ? (props.entries.find((entry) => entry.relativePath.toLowerCase() === selectedKey) ?? null)
      : null;
  const activeWorkflow =
    props.kind === "workflows"
      ? (props.entries.find((entry) => entry.relativePath.toLowerCase() === selectedKey) ?? null)
      : null;
  const activeEntry = activeSubagent ?? activeWorkflow;

  if (props.creating) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/65 px-4 py-2">
          <Button variant="ghost-muted" size="xs" onClick={props.onCancelCreate}>
            <ArrowLeftIcon aria-hidden />
            <span>
              <T>Back</T>
            </span>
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
    const Icon = isSubagents ? BotIcon : WorkflowIcon;

    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="shrink-0 space-y-1.5 border-b border-border/65 px-4 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <Button variant="ghost-muted" size="xs" onClick={() => props.onSelectPath(null)}>
              <ArrowLeftIcon aria-hidden />
              <span>{isSubagents ? <T>All agents</T> : <T>All workflows</T>}</span>
            </Button>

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

          {activeEntry ? (
            <div className="space-y-1 pt-0.5">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate">{activeEntry.name}</span>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-2xs text-muted-foreground">
                <span>{activeEntry.relativePath}</span>
                {activeSubagent?.model ? <span>model: {activeSubagent.model}</span> : null}
                {activeSubagent?.isolation ? (
                  <span>isolation: {activeSubagent.isolation}</span>
                ) : null}
                {activeSubagent?.runtimeMode ? (
                  <span>mode: {activeSubagent.runtimeMode}</span>
                ) : null}
                {activeSubagent?.readOnly ? (
                  <span>
                    <T>read-only</T>
                  </span>
                ) : null}
                {activeWorkflow?.subagents && activeWorkflow.subagents.length > 0 ? (
                  <span>
                    <T>
                      agents: <Var>{activeWorkflow.subagents.join(", ")}</Var>
                    </T>
                  </span>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="font-mono text-2xs text-muted-foreground">{activeRelativePath}</div>
          )}
        </div>

        {props.masterRoot ? (
          <EditableMarkdownSurface
            environmentId={props.environmentId}
            cwd={props.masterRoot}
            relativePath={activeRelativePath}
            threadRef={props.masterThreadRef}
            workspaceMutationId={null}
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
                <span className="truncate text-sm font-medium text-foreground">{entry.name}</span>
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
        {props.entries.length === 0 ? (
          <div className="py-10 text-center text-sm text-muted-foreground">
            {isSubagents ? (
              <T>No custom agents defined under subagents/ yet.</T>
            ) : (
              <T>No workflows defined under workflows/ yet.</T>
            )}
          </div>
        ) : null}
      </div>
    </ScrollArea>
  );
}
