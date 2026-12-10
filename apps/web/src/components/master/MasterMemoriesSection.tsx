import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, CheckIcon, FileTextIcon, Trash2Icon } from "lucide-react";

import { EditableMarkdownSurface } from "../files/EditableMarkdownSurface";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import type { ParsedMasterMemory } from "./masterMemoryFrontmatter";

export const MEMORY_INDEX_PATH = "MEMORY.md";

export interface LoadedMemoryEntry {
  readonly relativePath: string;
  readonly rawContents: string;
  readonly parsed: ParsedMasterMemory;
}

export function MasterMemoriesSection(props: {
  readonly environmentId: EnvironmentId;
  readonly masterRoot: string | undefined;
  readonly masterThreadRef: ScopedThreadRef;
  readonly memoryEntries: ReadonlyArray<LoadedMemoryEntry>;
  readonly selectedPath: string | null;
  readonly autoEditPath: string | null;
  readonly creating: boolean;
  readonly draftSlug: string;
  readonly saving: boolean;
  readonly onSelectPath: (relativePath: string | null) => void;
  readonly onChangeDraftSlug: (slug: string) => void;
  readonly onCancelCreate: () => void;
  readonly onSubmitCreate: () => void;
  readonly onDelete: (entry: LoadedMemoryEntry) => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const isMemoryIndexSelected =
    props.selectedPath?.toLowerCase() === MEMORY_INDEX_PATH.toLowerCase();
  const activeEntry: LoadedMemoryEntry | null = isMemoryIndexSelected
    ? null
    : (props.memoryEntries.find(
        (entry) => entry.relativePath.toLowerCase() === (props.selectedPath ?? "").toLowerCase(),
      ) ?? null);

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
              <T>Note name</T>
            </label>
            <Input
              autoFocus
              size="compact"
              value={props.draftSlug}
              onChange={(event) => props.onChangeDraftSlug(event.target.value)}
              placeholder={gt`e.g. feedback-concise-status`}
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

  if (isMemoryIndexSelected || activeEntry || props.selectedPath !== null) {
    const activeRelativePath = isMemoryIndexSelected
      ? MEMORY_INDEX_PATH
      : (activeEntry?.relativePath ?? props.selectedPath!);

    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/65 px-4 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <Button variant="ghost-muted" size="xs" onClick={() => props.onSelectPath(null)}>
              <ArrowLeftIcon aria-hidden />
              <span>
                <T>All memories</T>
              </span>
            </Button>
            <span className="truncate font-mono text-2xs text-muted-foreground">
              {activeRelativePath}
            </span>
          </div>

          {!isMemoryIndexSelected && activeEntry ? (
            <Button
              variant="ghost-destructive"
              size="icon-xs"
              onClick={() => props.onDelete(activeEntry)}
              aria-label={gt`Delete memory`}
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
        <button
          type="button"
          onClick={() => props.onSelectPath(MEMORY_INDEX_PATH)}
          className="flex w-full cursor-pointer items-center justify-between gap-3 py-2.5 text-left transition-colors hover:text-foreground"
        >
          <div className="flex min-w-0 items-center gap-2">
            <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate text-sm font-medium">
              <T>Memory index</T>
            </span>
          </div>
          <span className="shrink-0 font-mono text-2xs text-muted-foreground">
            {MEMORY_INDEX_PATH}
          </span>
        </button>

        {props.memoryEntries.map((entry) => (
          <button
            key={entry.relativePath}
            type="button"
            onClick={() => props.onSelectPath(entry.relativePath)}
            className="block w-full cursor-pointer py-3 text-left transition-colors hover:opacity-85"
          >
            <div className="flex items-baseline justify-between gap-3">
              <span className="truncate text-sm font-medium text-foreground">
                {entry.parsed.name}
              </span>
              {entry.parsed.modified ? (
                <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                  {entry.parsed.modified}
                </span>
              ) : null}
            </div>
            {entry.parsed.description ? (
              <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                {entry.parsed.description}
              </p>
            ) : null}
          </button>
        ))}

        {props.memoryEntries.length === 0 ? (
          <div className="py-8 text-center text-sm text-muted-foreground">
            <T>No memory topic files yet.</T>
          </div>
        ) : null}
      </div>
    </ScrollArea>
  );
}
