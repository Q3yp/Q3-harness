import type { ScopedThreadRef } from "@t3tools/contracts";

import ChatMarkdown from "../ChatMarkdown";
import { FileMarkdownPreview } from "../files/FileMarkdownPreview";

export function MasterReadOnlyMarkdown(props: {
  readonly masterRoot: string | undefined;
  readonly masterThreadRef: ScopedThreadRef;
  readonly relativePath: string;
  readonly text: string;
  readonly fallbackText?: string | undefined;
}) {
  if (props.masterRoot) {
    return (
      <FileMarkdownPreview
        cwd={props.masterRoot}
        relativePath={props.relativePath}
        text={props.text}
        threadRef={props.masterThreadRef}
        workspaceMutationId={null}
        className="text-sm leading-relaxed"
      />
    );
  }
  return (
    <div className="text-sm leading-relaxed">
      <ChatMarkdown text={props.fallbackText ?? props.text} cwd={props.masterRoot} />
    </div>
  );
}
