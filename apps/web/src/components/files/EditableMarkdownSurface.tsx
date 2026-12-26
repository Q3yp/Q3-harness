import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { normalizeLineBreaks, type FileContents, type PostRenderPhase } from "@pierre/diffs";
import {
  Editor,
  type EditorChangeEvent,
  type EditorFactory,
  type EditorOptions,
} from "@pierre/diffs/edit";
import { EditProvider, File, Virtualizer } from "@pierre/diffs/react";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { T } from "gt-react";
import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { useDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn, isMacPlatform } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { markdownPieces } from "./markdownPieces";
import { projectFileCacheKey } from "./fileContentRevision";
import {
  changeFileSaveSession,
  flushFileSaveSession,
  useFileSaveSession,
} from "./fileSaveSessions";
import { FILE_LINK_REVEAL_UNSAFE_CSS, FileSurfaceLoading } from "./fileSurfaceChrome";
import {
  getOptimisticProjectFileQueryData,
  getProjectFileContents,
  setProjectFileQueryData,
  useProjectFileQuery,
} from "./projectFilesQueryState";
import { useEditableAfterHighlight } from "./useEditableAfterHighlight";

type InlineMarkdownEditor = Editor<"file", undefined, undefined>;

const createInlineMarkdownEditor: EditorFactory<undefined, undefined> = (
  editorType,
  options,
  editStateKey,
) => new Editor(editorType, options, editStateKey);

const INLINE_MARKDOWN_EDITOR_UNSAFE_CSS = `
  ${FILE_LINK_REVEAL_UNSAFE_CSS}

  :host,
  [data-file],
  [data-code],
  [data-virtualizer-buffer],
  diffs-container {
    --diffs-bg: var(--background) !important;
    --diffs-light-bg: var(--background) !important;
    --diffs-dark-bg: var(--background) !important;
    --diffs-font-size: 0.875rem;
    --diffs-line-height: 1.65;
    --diffs-padding-top: 0px;
    --diffs-padding-bottom: 24px;
    background-color: var(--background) !important;
    color: var(--foreground) !important;
  }
`;

function inlineMarkdownFileContents(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
): FileContents {
  return {
    name: relativePath,
    contents,
    cacheKey: `inline-md:${environmentId}:${projectFileCacheKey(cwd, relativePath, contents)}`,
  };
}

function isInteractiveDoubleClickTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target.closest("a, button, input, textarea, summary, [role='button'], [role='checkbox']") !==
    null
  );
}

function InlineEditableMarkdownEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly contents: string;
  readonly resolvedTheme: "light" | "dark";
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
  readonly onExitEdit: () => void;
}) {
  const { environmentId, cwd, relativePath, contents, resolvedTheme, onPendingChange, onExitEdit } =
    props;
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<InlineMarkdownEditor | null>(null);
  const exitEditStable = useStableCallback(onExitEdit);
  const saveTarget = { environmentId, cwd, relativePath };
  useFileSaveSession(saveTarget, onPendingChange);

  const [externalFile, setExternalFile] = useState(() =>
    inlineMarkdownFileContents(environmentId, cwd, relativePath, contents),
  );
  const [editedContents, setEditedContents] = useState<string | null>(null);
  if (contents !== (editedContents ?? externalFile.contents)) {
    setExternalFile(inlineMarkdownFileContents(environmentId, cwd, relativePath, contents));
    setEditedContents(null);
  }

  const { ready: editable, onPostRender: onEditablePostRender } =
    useEditableAfterHighlight(externalFile);

  const editorOptions: EditorOptions<"file", undefined, undefined> = {
    onAttach: (editor) => {
      editorRef.current = editor;
      queueMicrotask(() => {
        if (editorRef.current !== editor) return;
        const hasCaret = Boolean(editor.getViewState().selections?.length);
        editor.focus(
          hasCaret ? { preventScroll: true } : { preventScroll: true, lineNumber: "first-visible" },
        );
      });
    },
    onComplete: () => {
      editorRef.current = null;
    },
  };

  const handleEditChange = ({ file, editor }: EditorChangeEvent<"file", undefined, undefined>) => {
    if (
      editedContents === null &&
      normalizeLineBreaks(file.contents) === normalizeLineBreaks(externalFile.contents)
    ) {
      editor.getEditState()?.document?.clearHistory();
      return;
    }
    const previousContents = getProjectFileContents(environmentId, cwd, relativePath);
    if (file.contents === previousContents) return;
    setEditedContents(file.contents);
    setProjectFileQueryData(
      environmentId,
      cwd,
      relativePath,
      file.contents,
      previousContents ?? externalFile.contents,
    );
    changeFileSaveSession(saveTarget, file.contents);
  };

  const handlePostRender = (
    _fileContainer: HTMLElement,
    instance: { readonly file?: FileContents | undefined },
    phase: PostRenderPhase,
  ) => {
    onEditablePostRender(instance.file, phase);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- installs outside-click, blur, and keyboard exit listeners on the inline editor surface
  useEffect(() => {
    const root = surfaceRef.current;
    if (!root) return;
    const ownerDoc = root.ownerDocument;
    const mac = isMacPlatform(navigator.platform);

    const handlePointerDown = (event: PointerEvent) => {
      if (event.composedPath().includes(root)) return;
      exitEditStable();
    };

    const handleFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && root.contains(next)) return;
      if (next !== null) exitEditStable();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const inSurface =
        event.composedPath().includes(root) ||
        Boolean(root.querySelector<HTMLElement>("diffs-container")?.shadowRoot?.activeElement);
      if (!inSurface) return;

      const isMod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (
        event.key === "Escape" ||
        (isMod && event.key === "Enter") ||
        (isMod && event.key.toLowerCase() === "s")
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        exitEditStable();
      }
    };

    ownerDoc.addEventListener("pointerdown", handlePointerDown, true);
    ownerDoc.addEventListener("keydown", handleKeyDown, true);
    root.addEventListener("focusout", handleFocusOut);
    return () => {
      ownerDoc.removeEventListener("pointerdown", handlePointerDown, true);
      ownerDoc.removeEventListener("keydown", handleKeyDown, true);
      root.removeEventListener("focusout", handleFocusOut);
    };
  }, [exitEditStable]);

  return (
    <EditProvider createEditor={createInlineMarkdownEditor}>
      <div
        ref={surfaceRef}
        className="flex min-h-0 flex-1 flex-col bg-background [--code-background:var(--background)]"
        data-markdown-inline-editor="true"
      >
        <Virtualizer
          className="file-preview-virtualizer scrollbar-gutter-both min-h-0 flex-1 overflow-auto bg-background"
          config={{
            overscrollSize: 600,
            intersectionObserverMargin: 1200,
          }}
        >
          <File<undefined>
            file={externalFile}
            edit={editable}
            editorOptions={editorOptions}
            onEditChange={handleEditChange}
            options={{
              disableFileHeader: true,
              disableLineNumbers: true,
              enableGutterUtility: false,
              enableLineSelection: false,
              overflow: "wrap",
              theme: diffThemeName,
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              themeType: resolvedTheme,
              unsafeCSS: INLINE_MARKDOWN_EDITOR_UNSAFE_CSS,
              onPostRender: handlePostRender,
            }}
            className="mx-auto min-h-full w-full max-w-4xl bg-background px-6 py-5"
          />
        </Virtualizer>
      </div>
    </EditProvider>
  );
}

export function EditableMarkdownSurface(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  /** Pre-loaded contents (e.g. from FilePreviewPanel); when omitted, reads via useProjectFileQuery. */
  readonly contentsOverride?: string | undefined;
  readonly readOnly?: boolean | undefined;
  readonly initialEditing?: boolean | undefined;
  readonly allowEmptyWhenMissing?: boolean | undefined;
  readonly emptyPlaceholder?: ReactNode;
  readonly className?: string | undefined;
  readonly onPendingChange?: ((relativePath: string, pending: boolean) => void) | undefined;
  readonly onSaved?: (() => void) | undefined;
}) {
  const { resolvedTheme } = useTheme();
  const canWriteFiles = useEnvironmentScope(props.environmentId, AuthFilesystemWriteScope);
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);

  const shouldQueryFile = props.contentsOverride === undefined;
  const canAttemptEdit = props.readOnly !== true && canWriteFiles;
  const targetKey = `${props.environmentId}\0${props.cwd}\0${props.relativePath}`;
  const [editState, setEditState] = useState<{
    readonly targetKey: string;
    readonly editing: boolean;
  }>(() => ({
    targetKey,
    editing: Boolean(props.initialEditing) && canAttemptEdit,
  }));
  const isEditingCurrentTarget =
    editState.targetKey === targetKey && editState.editing && canAttemptEdit;

  const queriedFile = useProjectFileQuery(
    props.environmentId,
    props.cwd,
    props.relativePath,
    shouldQueryFile,
    undefined,
    isEditingCurrentTarget ? undefined : props.workspaceMutationId,
  );

  const contents =
    props.contentsOverride !== undefined
      ? props.contentsOverride
      : (queriedFile.data?.contents ?? (props.allowEmptyWhenMissing ? "" : null));

  const effectiveReadOnly =
    !canAttemptEdit || queriedFile.data?.readOnly === true || queriedFile.data?.truncated === true;

  if (editState.targetKey !== targetKey) {
    setEditState({
      targetKey,
      editing: Boolean(props.initialEditing) && !effectiveReadOnly,
    });
  } else if (editState.editing && effectiveReadOnly) {
    setEditState({ targetKey, editing: false });
  }

  const editing = editState.editing && !effectiveReadOnly;

  const wasPendingRef = useRef(false);
  const handlePendingChange = useStableCallback((relativePath: string, pending: boolean) => {
    props.onPendingChange?.(relativePath, pending);
    if (pending) {
      wasPendingRef.current = true;
    } else if (wasPendingRef.current) {
      wasPendingRef.current = false;
      props.onSaved?.();
    }
  });

  const saveTarget = {
    environmentId: props.environmentId,
    cwd: props.cwd,
    relativePath: props.relativePath,
  };
  useFileSaveSession(saveTarget, handlePendingChange);

  const enterEdit = () => {
    if (effectiveReadOnly) return;
    window.getSelection()?.removeAllRanges();
    setEditState({ targetKey, editing: true });
  };

  const exitEdit = () => {
    flushFileSaveSession(saveTarget);
    setEditState({ targetKey, editing: false });
  };

  const handleReadDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (effectiveReadOnly || isInteractiveDoubleClickTarget(event.target)) return;
    event.preventDefault();
    enterEdit();
  };

  if (shouldQueryFile && queriedFile.isPending && contents === null) {
    return <FileSurfaceLoading />;
  }

  if (contents === null) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
        {props.emptyPlaceholder ?? <T>File not found.</T>}
      </div>
    );
  }

  if (editing) {
    return (
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-hidden bg-background",
          props.className,
        )}
        data-markdown-surface="edit"
      >
        <DiffWorkerPoolProvider>
          <InlineEditableMarkdownEditor
            key={`${targetKey}:${resolvedTheme}`}
            environmentId={props.environmentId}
            cwd={props.cwd}
            relativePath={props.relativePath}
            contents={contents}
            resolvedTheme={resolvedTheme}
            onPendingChange={handlePendingChange}
            onExitEdit={exitEdit}
          />
        </DiffWorkerPoolProvider>
      </div>
    );
  }

  const onTaskListChange = effectiveReadOnly
    ? undefined
    : ({ markerOffset, checked }: { readonly markerOffset: number; readonly checked: boolean }) => {
        const currentContents =
          getOptimisticProjectFileQueryData(props.environmentId, props.cwd, props.relativePath)
            ?.contents ?? contents;
        const nextContents = setMarkdownTaskChecked(currentContents, markerOffset, checked);
        if (nextContents === currentContents) return;
        setProjectFileQueryData(
          props.environmentId,
          props.cwd,
          props.relativePath,
          nextContents,
          currentContents,
        );
        changeFileSaveSession(saveTarget, nextContents);
      };

  const isEmpty = contents.trim().length === 0;

  return (
    <div
      className={cn("flex min-h-0 flex-1 flex-col overflow-hidden bg-background", props.className)}
      data-markdown-surface="read"
      onDoubleClick={handleReadDoubleClick}
    >
      {isEmpty ? (
        <div
          className={cn(
            "mx-auto flex min-h-0 w-full max-w-4xl flex-1 px-6 py-5 text-sm text-muted-foreground",
            !effectiveReadOnly && "cursor-text",
          )}
          onClick={!effectiveReadOnly ? enterEdit : undefined}
        >
          {props.emptyPlaceholder ?? <T>Double-click to start writing…</T>}
        </div>
      ) : (
        <ChunkedMarkdown
          text={contents}
          pieces={markdownPieces(contents, math)}
          cwd={props.cwd}
          relativePath={props.relativePath}
          threadRef={props.threadRef}
          workspaceMutationId={props.workspaceMutationId}
          onTaskListChange={onTaskListChange}
        />
      )}
    </div>
  );
}
