import type { MasterSubagentEntry, MasterWorkflowEntry, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ArrowLeftIcon, BotIcon, PencilIcon, Trash2Icon, WorkflowIcon } from "lucide-react";

import { Button } from "../ui/button";
import { MasterMarkdownEditor } from "./MasterMarkdownEditor";
import { MasterReadOnlyMarkdown } from "./MasterReadOnlyMarkdown";

export type MasterCatalogKind = "subagents" | "workflows";

type CatalogEntry = MasterSubagentEntry | MasterWorkflowEntry;

interface MasterCatalogSectionBaseProps {
  readonly masterRoot: string | undefined;
  readonly masterThreadRef: ScopedThreadRef;
  readonly selectedPath: string | null;
  readonly creating: boolean;
  readonly editing: boolean;
  readonly draftSlug: string;
  readonly draftContents: string;
  readonly saving: boolean;
  readonly onSelectPath: (relativePath: string | null) => void;
  readonly onChangeDraftSlug: (slug: string) => void;
  readonly onChangeDraftContents: (contents: string) => void;
  readonly onStartEdit: (relativePath: string) => void;
  readonly onCancelEdit: () => void;
  readonly onSaveEdit: (relativePath: string) => void;
  readonly onCancelCreate: () => void;
  readonly onSubmitCreate: () => void;
  readonly onDelete: (entry: CatalogEntry) => void;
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
      <MasterMarkdownEditor
        backLabel={<T>Back</T>}
        submitLabel={<T>Create</T>}
        rows={16}
        value={props.draftContents}
        saving={props.saving}
        submitDisabled={props.draftSlug.trim().length === 0}
        onChange={props.onChangeDraftContents}
        onCancel={props.onCancelCreate}
        onSubmit={props.onSubmitCreate}
        slugField={{
          label: isSubagents ? <T>Agent slug</T> : <T>Workflow slug</T>,
          value: props.draftSlug,
          onChange: props.onChangeDraftSlug,
          placeholder: isSubagents ? gt`e.g. ui-review` : gt`e.g. release-checklist`,
          mono: true,
        }}
      />
    );
  }

  if (activeEntry) {
    const Icon = isSubagents ? BotIcon : WorkflowIcon;

    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2 border-b border-border/65 pb-3">
          <Button variant="ghost-muted" size="xs" onClick={() => props.onSelectPath(null)}>
            <ArrowLeftIcon aria-hidden />
            <span>{isSubagents ? <T>All agents</T> : <T>All workflows</T>}</span>
          </Button>

          {!props.editing ? (
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="xs"
                onClick={() => props.onStartEdit(activeEntry.relativePath)}
              >
                <PencilIcon aria-hidden />
                <span>
                  <T>Edit</T>
                </span>
              </Button>
              <Button
                variant="ghost-destructive"
                size="icon-xs"
                onClick={() => props.onDelete(activeEntry)}
                aria-label={isSubagents ? gt`Delete custom agent` : gt`Delete workflow`}
              >
                <Trash2Icon aria-hidden />
              </Button>
            </div>
          ) : null}
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span>{activeEntry.name}</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-2xs text-muted-foreground">
            <span>{activeEntry.relativePath}</span>
            {activeSubagent?.model ? <span>model: {activeSubagent.model}</span> : null}
            {activeSubagent?.isolation ? <span>isolation: {activeSubagent.isolation}</span> : null}
            {activeSubagent?.runtimeMode ? <span>mode: {activeSubagent.runtimeMode}</span> : null}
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
          {activeEntry.description ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {activeEntry.description}
            </p>
          ) : null}
        </div>

        {props.editing ? (
          <MasterMarkdownEditor
            rows={18}
            value={props.draftContents}
            saving={props.saving}
            onChange={props.onChangeDraftContents}
            onCancel={props.onCancelEdit}
            onSubmit={() => props.onSaveEdit(activeEntry.relativePath)}
          />
        ) : (
          <MasterReadOnlyMarkdown
            masterRoot={props.masterRoot}
            masterThreadRef={props.masterThreadRef}
            relativePath={activeEntry.relativePath}
            text={activeEntry.body}
          />
        )}
      </div>
    );
  }

  return (
    <div className="divide-y divide-border/60">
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
  );
}
