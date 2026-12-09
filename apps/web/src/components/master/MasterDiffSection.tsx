import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  MasterChangeFileDiff,
  MasterChangeHistoryEntry,
} from "@t3tools/contracts";
import { T, useMessages } from "gt-react";
import { ArrowUpRightIcon, FileDiffIcon } from "lucide-react";

import { useClientSettings } from "~/hooks/useSettings";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { buildFileDiffEntries, getRenderablePatch, useDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import type { MasterInlineDiffPayload } from "~/rightPanelStore";
import { useQuietThreadShell } from "~/state/entities";
import { formatDateTimeTimestamp, formatDayAwareTimestamp } from "~/timestampFormat";
import { DiffStatLabel } from "../chat/DiffStatLabel";
import { StyledDiffCodeView } from "../diffs/StyledDiffCodeView";
import { Button } from "../ui/button";

function changeKindLabel(kind: MasterChangeHistoryEntry["kind"]) {
  switch (kind) {
    case "dream":
      return <T>Dream consolidation</T>;
    case "turn":
      return <T>Master turn</T>;
    case "edit":
      return <T>Manual edit</T>;
  }
}

export function MasterDiffSection(props: {
  readonly environmentId: EnvironmentId;
  readonly changeHistory: ReadonlyArray<MasterChangeHistoryEntry>;
  readonly selectedChangeId: string | null;
  readonly selectedDiffFilePath: string | null;
  readonly activeInlineDiff: MasterInlineDiffPayload | null;
  readonly onSelectChange: (changeId: string, firstFilePath: string | null) => void;
  readonly onSelectFile: (filePath: string) => void;
  readonly onOpenFile: (filePath: string) => void;
}) {
  const messages = useMessages();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);

  const activeHistoryEntry: MasterChangeHistoryEntry | null =
    props.selectedChangeId !== null
      ? (props.changeHistory.find((entry) => entry.id === props.selectedChangeId) ??
        props.changeHistory[0] ??
        null)
      : props.activeInlineDiff !== null
        ? null
        : (props.changeHistory[0] ?? null);

  const sourceThreadShell = useQuietThreadShell(
    activeHistoryEntry?.threadId
      ? scopeThreadRef(props.environmentId, activeHistoryEntry.threadId)
      : null,
  );

  const activeDiffFiles: ReadonlyArray<MasterChangeFileDiff> =
    activeHistoryEntry?.files ??
    (props.activeInlineDiff
      ? [
          {
            path: props.activeInlineDiff.filePath as MasterChangeFileDiff["path"],
            status: "modified" as const,
            additions: 0 as MasterChangeFileDiff["additions"],
            deletions: 0 as MasterChangeFileDiff["deletions"],
            patch: props.activeInlineDiff.patch,
          },
        ]
      : []);

  const activeDiffFile: MasterChangeFileDiff | null =
    (props.selectedDiffFilePath !== null
      ? activeDiffFiles.find(
          (file) => file.path.toLowerCase() === props.selectedDiffFilePath!.toLowerCase(),
        )
      : undefined) ??
    activeDiffFiles[0] ??
    null;

  if (!activeDiffFile) {
    return (
      <div className="py-10 text-center text-sm text-muted-foreground">
        <T>No Master file changes recorded yet.</T>
      </div>
    );
  }

  const cacheScope = `master-diff:${activeHistoryEntry?.id ?? "inline"}:${activeDiffFile.path}`;
  const renderable = getRenderablePatch(activeDiffFile.patch, cacheScope, {}, messages);
  const diffItems =
    renderable?.kind === "files"
      ? buildFileDiffEntries(renderable.files).map(({ fileDiff, fileKey, fileVersion }) => ({
          type: "diff" as const,
          id: fileKey,
          fileDiff,
          version: fileVersion,
        }))
      : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 space-y-3 border-b border-border/60 p-4 pb-3">
        {props.changeHistory.length > 1 ? (
          <div className="flex flex-wrap items-center gap-1">
            {props.changeHistory.slice(0, 6).map((entry) => {
              const selected = activeHistoryEntry?.id === entry.id;
              return (
                <Button
                  key={entry.id}
                  size="micro"
                  variant={selected ? "secondary" : "ghost-muted"}
                  onClick={() => props.onSelectChange(entry.id, entry.files[0]?.path ?? null)}
                >
                  <span>
                    {changeKindLabel(entry.kind)} ·{" "}
                    {formatDayAwareTimestamp(
                      entry.createdAt,
                      timestampFormat,
                      undefined,
                      undefined,
                      messages,
                    )}
                  </span>
                </Button>
              );
            })}
          </div>
        ) : null}

        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-2 text-sm font-medium text-foreground">
              <FileDiffIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate">
                {activeHistoryEntry
                  ? changeKindLabel(activeHistoryEntry.kind)
                  : (props.activeInlineDiff?.title ?? activeDiffFile.path)}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
              <span className="font-mono">{activeDiffFile.path}</span>
              {sourceThreadShell ? (
                <span className="max-w-44 truncate">{sourceThreadShell.title}</span>
              ) : null}
              {activeHistoryEntry ? (
                <span>
                  {formatDateTimeTimestamp(activeHistoryEntry.createdAt, timestampFormat)}
                </span>
              ) : null}
              <DiffStatLabel
                additions={activeDiffFile.additions}
                deletions={activeDiffFile.deletions}
                layout="inline"
                hideZero
              />
            </div>
          </div>

          {activeDiffFile.status !== "deleted" ? (
            <Button
              variant="outline"
              size="xs"
              onClick={() => props.onOpenFile(activeDiffFile.path)}
            >
              <span>
                <T>Open file</T>
              </span>
              <ArrowUpRightIcon aria-hidden />
            </Button>
          ) : null}
        </div>

        {activeDiffFiles.length > 1 ? (
          <div className="flex flex-wrap gap-1.5">
            {activeDiffFiles.map((file) => {
              const selected = file.path.toLowerCase() === activeDiffFile.path.toLowerCase();
              return (
                <Button
                  key={file.path}
                  size="micro"
                  variant={selected ? "secondary" : "outline"}
                  onClick={() => props.onSelectFile(file.path)}
                >
                  <span className="font-mono">{file.path}</span>
                  <DiffStatLabel
                    additions={file.additions}
                    deletions={file.deletions}
                    layout="inline"
                    hideZero
                  />
                </Button>
              );
            })}
          </div>
        ) : null}
      </div>

      {diffItems && diffItems.length > 0 ? (
        <StyledDiffCodeView
          className="min-h-0 flex-1 overflow-auto"
          items={diffItems}
          options={{
            diffStyle: "unified",
            lineDiffType: "none",
            overflow: "wrap",
            theme: diffThemeName,
            preferredHighlighter: PREFERRED_HIGHLIGHTER,
            themeType: resolvedTheme,
            disableFileHeader: true,
          }}
        />
      ) : (
        <pre className="min-h-0 flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed text-foreground/85 whitespace-pre">
          {renderable?.kind === "raw" ? renderable.text : activeDiffFile.patch}
        </pre>
      )}
    </div>
  );
}
