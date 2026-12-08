import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, FileTextIcon, PencilIcon, Trash2Icon } from "lucide-react";

import ChatMarkdown from "../ChatMarkdown";
import { FileMarkdownPreview } from "../files/FileMarkdownPreview";
import { Button } from "../ui/button";
import { MasterMarkdownEditor } from "./MasterMarkdownEditor";
import type { ParsedMasterMemory } from "./masterMemoryFrontmatter";

export const MEMORY_INDEX_PATH = "MEMORY.md";

export interface LoadedMemoryEntry {
  readonly relativePath: string;
  readonly rawContents: string;
  readonly parsed: ParsedMasterMemory;
}

export function MasterMemoriesSection(props: {
  readonly masterRoot: string | undefined;
  readonly masterThreadRef: ScopedThreadRef;
  readonly memoryIndexContents: string;
  readonly memoryEntries: ReadonlyArray<LoadedMemoryEntry>;
  readonly selectedPath: string | null;
  readonly editing: boolean;
  readonly creating: boolean;
  readonly draftSlug: string;
  readonly draftContents: string;
  readonly saving: boolean;
  readonly onSelectPath: (relativePath: string | null) => void;
  readonly onChangeDraftSlug: (slug: string) => void;
  readonly onChangeDraftContents: (contents: string) => void;
  readonly onStartEdit: (contents: string) => void;
  readonly onCancelEdit: () => void;
  readonly onSaveEdit: (relativePath: string, reassembleAgents: boolean) => void;
  readonly onCancelCreate: () => void;
  readonly onSubmitCreate: () => void;
  readonly onDelete: (entry: LoadedMemoryEntry) => void;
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
      <MasterMarkdownEditor
        backLabel={<T>Back</T>}
        rows={14}
        value={props.draftContents}
        saving={props.saving}
        submitDisabled={props.draftSlug.trim().length === 0}
        onChange={props.onChangeDraftContents}
        onCancel={props.onCancelCreate}
        onSubmit={props.onSubmitCreate}
        slugField={{
          label: <T>Note name</T>,
          value: props.draftSlug,
          onChange: props.onChangeDraftSlug,
          placeholder: gt`e.g. feedback-concise-status`,
        }}
      />
    );
  }

  if (isMemoryIndexSelected || activeEntry) {
    const activeRelativePath = isMemoryIndexSelected
      ? MEMORY_INDEX_PATH
      : activeEntry!.relativePath;
    const rawPreviewText = isMemoryIndexSelected
      ? props.memoryIndexContents
      : activeEntry!.rawContents;

    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2 border-b border-border/65 pb-3">
          <Button variant="ghost-muted" size="xs" onClick={() => props.onSelectPath(null)}>
            <ArrowLeftIcon aria-hidden />
            <span>
              <T>All memories</T>
            </span>
          </Button>

          {!props.editing ? (
            <div className="flex items-center gap-1.5">
              <Button variant="outline" size="xs" onClick={() => props.onStartEdit(rawPreviewText)}>
                <PencilIcon aria-hidden />
                <span>
                  <T>Edit</T>
                </span>
              </Button>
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
          ) : null}
        </div>

        <div className="space-y-1">
          <div className="text-sm font-medium">
            {isMemoryIndexSelected ? <T>Memory index</T> : activeEntry?.parsed.name}
          </div>
          <div className="flex items-center gap-2 font-mono text-2xs text-muted-foreground">
            <span>{activeRelativePath}</span>
            {!isMemoryIndexSelected && activeEntry?.parsed.modified ? (
              <span>· {activeEntry.parsed.modified}</span>
            ) : null}
          </div>
        </div>

        {props.editing ? (
          <MasterMarkdownEditor
            rows={16}
            value={props.draftContents}
            saving={props.saving}
            onChange={props.onChangeDraftContents}
            onCancel={props.onCancelEdit}
            onSubmit={() => props.onSaveEdit(activeRelativePath, isMemoryIndexSelected)}
          />
        ) : props.masterRoot ? (
          <FileMarkdownPreview
            cwd={props.masterRoot}
            relativePath={activeRelativePath}
            text={rawPreviewText}
            threadRef={props.masterThreadRef}
            workspaceMutationId={null}
            className="text-sm leading-relaxed"
          />
        ) : (
          <div className="text-sm leading-relaxed">
            <ChatMarkdown
              text={
                isMemoryIndexSelected ? props.memoryIndexContents : (activeEntry?.parsed.body ?? "")
              }
              cwd={props.masterRoot}
            />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="divide-y divide-border/60">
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
  );
}
