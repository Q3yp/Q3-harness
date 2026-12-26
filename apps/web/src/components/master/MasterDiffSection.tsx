import type { FileDiffMetadata } from "@pierre/diffs/types";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MasterChangeFileDiff, MasterChangeHistoryEntry } from "@t3tools/contracts/master";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, MoonIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { buildFileDiffEntries, getRenderablePatch, useDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import type { MasterInlineDiffPayload } from "~/rightPanelStore";
import { projectEnvironment } from "~/state/projects";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { getDiffHeaderClickAction } from "../diffs/diffHeaderClick";
import { StyledDiffCodeView } from "../diffs/StyledDiffCodeView";
import { Button } from "../ui/button";
import {
  selectBucketWindowEntries,
  type MasterChangeBadgeBucket,
  type MasterChangeWindow,
} from "./masterChangeBadgeStore";
import { computeNetMasterFileDiffs, pathsNeedingCurrentContent } from "./masterNetDiff";

function applyFileDiffStatus(
  fileDiff: FileDiffMetadata,
  source: MasterChangeFileDiff,
): FileDiffMetadata {
  const nextName = fileDiff.name && fileDiff.name.length > 0 ? fileDiff.name : source.path;
  const nextType =
    source.status === "added" ? "new" : source.status === "deleted" ? "deleted" : fileDiff.type;
  if (nextName === fileDiff.name && nextType === fileDiff.type) return fileDiff;
  return {
    ...fileDiff,
    name: nextName,
    type: nextType,
  };
}

export function MasterDiffSection(props: {
  readonly environmentId: EnvironmentId;
  readonly masterRoot: string | undefined;
  readonly allChangeHistory: ReadonlyArray<MasterChangeHistoryEntry>;
  readonly bucket: MasterChangeBadgeBucket | null;
  readonly diffWindow: MasterChangeWindow | null;
  readonly activeInlineDiff: MasterInlineDiffPayload | null;
  readonly onOpenFile: (filePath: string) => void;
  readonly onTriggerDream?: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);

  const readFileRunner = useAtomQueryRunner(projectEnvironment.readFile, {
    label: "master net diff read file",
    reportFailure: false,
    refresh: true,
  });
  const readFileStable = useStableCallback(readFileRunner);

  const windowEntries =
    props.activeInlineDiff === null
      ? selectBucketWindowEntries(props.allChangeHistory, props.bucket, props.diffWindow)
      : [];
  const neededPaths =
    props.activeInlineDiff === null ? pathsNeedingCurrentContent(windowEntries) : [];
  const neededPathsKey = neededPaths.join("\0");
  const windowKey = windowEntries.map((entry) => entry.id).join("\0");
  const fetchKey = `${props.masterRoot ?? ""}\0${props.environmentId}\0${neededPathsKey}\0${windowKey}`;

  const [loadedContentsState, setLoadedContentsState] = useState<{
    readonly key: string;
    readonly map: ReadonlyMap<string, string | null>;
  }>({ key: "", map: new Map() });
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads current disk contents for files touched by multiple unseen Master turns to compute a single net diff
  useEffect(() => {
    if (!props.masterRoot || neededPathsKey.length === 0) return;
    let cancelled = false;
    const paths = neededPathsKey.split("\0");
    void Promise.all(
      paths.map((relativePath) =>
        readFileStable({
          environmentId: props.environmentId,
          input: { cwd: props.masterRoot!, relativePath, allowMissing: true },
        }).then((result): readonly [string, string | null] => {
          if (result._tag !== "Success" || result.value.exists === false) {
            return [relativePath.toLowerCase(), null];
          }
          return [relativePath.toLowerCase(), result.value.contents];
        }),
      ),
    ).then((entries) => {
      if (cancelled) return;
      setLoadedContentsState({
        key: fetchKey,
        map: new Map(entries),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [props.masterRoot, props.environmentId, neededPathsKey, fetchKey, readFileStable]);

  const waitingForContents =
    props.activeInlineDiff === null &&
    Boolean(props.masterRoot) &&
    neededPaths.length > 0 &&
    loadedContentsState.key !== fetchKey;

  const activeDiffFiles: ReadonlyArray<MasterChangeFileDiff> =
    props.activeInlineDiff !== null
      ? [
          {
            path: props.activeInlineDiff.filePath as MasterChangeFileDiff["path"],
            status: "modified" as const,
            additions: 0 as MasterChangeFileDiff["additions"],
            deletions: 0 as MasterChangeFileDiff["deletions"],
            patch: props.activeInlineDiff.patch,
          },
        ]
      : computeNetMasterFileDiffs({
          allChangeHistory: props.allChangeHistory,
          windowEntries,
          currentContentsByPath:
            loadedContentsState.key === fetchKey ? loadedContentsState.map : new Map(),
        });

  if (waitingForContents) {
    return <div className="min-h-0 flex-1" data-master-diff-view="loading" />;
  }

  if (activeDiffFiles.length === 0) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-center text-sm text-muted-foreground"
        data-master-diff-view="empty"
      >
        <span>
          {props.bucket === "dream" ? (
            <T>No Dream changes recorded yet.</T>
          ) : (
            <T>No Master file changes recorded yet.</T>
          )}
        </span>
        {props.bucket === "dream" && props.onTriggerDream ? (
          <Button variant="outline" size="xs" onClick={props.onTriggerDream}>
            <MoonIcon aria-hidden />
            <span>
              <T>Run Dream</T>
            </span>
          </Button>
        ) : null}
      </div>
    );
  }

  const parsedFiles: Array<FileDiffMetadata> = [];
  const rawFallbacks: Array<string> = [];
  const deletedPaths = new Set<string>();
  const scopePrefix =
    props.activeInlineDiff !== null
      ? "master-diff:inline"
      : `master-diff:${props.bucket ?? "all"}:${windowKey}`;

  for (const file of activeDiffFiles) {
    if (file.status === "deleted") {
      deletedPaths.add(file.path.toLowerCase());
    }
    const renderable = getRenderablePatch(file.patch, `${scopePrefix}:${file.path}`, {}, messages);
    if (renderable?.kind === "files") {
      for (const parsed of renderable.files) {
        if (parsed.hunks.length === 0) continue;
        parsedFiles.push(applyFileDiffStatus(parsed, file));
      }
    } else {
      rawFallbacks.push(renderable?.kind === "raw" ? renderable.text : file.patch);
    }
  }

  const diffEntries = buildFileDiffEntries(parsedFiles);
  const toggleFile = (fileKey: string) => {
    setCollapsedKeys((current) => {
      const next = new Set(current);
      if (next.has(fileKey)) next.delete(fileKey);
      else next.add(fileKey);
      return next;
    });
  };

  if (diffEntries.length === 0) {
    return (
      <pre
        className="min-h-0 flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed text-foreground/85 whitespace-pre"
        data-master-diff-view="true"
      >
        {rawFallbacks.join("\n\n")}
      </pre>
    );
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-master-diff-view="true"
      onClickCapture={(event) => {
        const action = getDiffHeaderClickAction(event.nativeEvent);
        if (action?.type === "open") {
          if (!deletedPaths.has(action.filePath.toLowerCase())) {
            props.onOpenFile(action.filePath);
          }
        } else if (action?.type === "toggle") {
          toggleFile(action.fileKey);
        }
      }}
    >
      <StyledDiffCodeView
        className="min-h-0 flex-1 overflow-auto"
        items={diffEntries.map(({ fileDiff, fileKey, fileVersion }) => {
          const collapsed = collapsedKeys.has(fileKey);
          return {
            type: "diff" as const,
            id: fileKey,
            fileDiff,
            version: fileVersion + Number(collapsed),
            collapsed,
          };
        })}
        options={{
          diffStyle: "unified",
          lineDiffType: "none",
          overflow: "wrap",
          theme: diffThemeName,
          preferredHighlighter: PREFERRED_HIGHLIGHTER,
          themeType: resolvedTheme,
        }}
        renderHeaderPrefix={(item) => {
          const collapsed = item.collapsed === true;
          return (
            <Button
              size="icon-micro"
              variant="ghost-muted"
              data-diff-file-key={item.id}
              aria-expanded={!collapsed}
              aria-label={collapsed ? gt`Expand diff` : gt`Collapse diff`}
              className="mr-1"
              onClick={(event) => {
                event.stopPropagation();
                toggleFile(item.id);
              }}
            >
              {collapsed ? (
                <ChevronRightIcon className="size-4" />
              ) : (
                <ChevronDownIcon className="size-4" />
              )}
            </Button>
          );
        }}
      />
    </div>
  );
}
