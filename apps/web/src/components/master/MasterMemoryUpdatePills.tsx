import { T } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import type { MasterBrainTarget } from "~/rightPanelStore";
import type { MasterMemoryUpdate } from "./masterMemoryFrontmatter";

function updateLabel(update: MasterMemoryUpdate) {
  switch (update.kind) {
    case "principles":
      return <T>Updated behavior principles</T>;
    case "user":
      return <T>Updated user profile</T>;
    case "interactions":
      return <T>Updated user interactions</T>;
    case "persona":
      return <T>Updated identity & worldview</T>;
    case "index":
      return <T>Updated memory</T>;
    case "workflow":
      return <T>Updated workflow</T>;
    case "subagent":
      return <T>Updated custom agent</T>;
    case "memory":
      return <T>Saved to long-term memory</T>;
  }
}

export function MasterMemoryUpdatePills(props: {
  readonly updates: ReadonlyArray<MasterMemoryUpdate>;
  readonly onOpenBrain: (target: MasterBrainTarget) => void;
}) {
  if (props.updates.length === 0) return null;
  const visibleUpdates = props.updates.slice(0, 3);

  return (
    <div
      className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground/75"
      data-master-memory-updates="true"
    >
      {visibleUpdates.map((update) => (
        <button
          key={update.filePath}
          type="button"
          onClick={() =>
            update.diffStr !== undefined
              ? props.onOpenBrain({
                  section: "diff",
                  filePath: update.filePath,
                  inlineDiff: {
                    title: update.filePath,
                    filePath: update.filePath,
                    patch: update.diffStr,
                  },
                })
              : props.onOpenBrain({
                  section: update.section,
                  filePath: update.filePath,
                })
          }
          className="inline-flex cursor-pointer items-center gap-1 rounded-sm py-0.5 text-left text-xs text-muted-foreground/75 transition-colors hover:text-foreground"
        >
          <span>{updateLabel(update)}</span>
          <span aria-hidden className="text-muted-foreground/45">
            ·
          </span>
          <span className="inline-flex items-center gap-0.5 text-muted-foreground/80">
            {update.diffStr !== undefined ? <T>View diff</T> : <T>View</T>}
            <ChevronRightIcon className="size-3 opacity-70" />
          </span>
        </button>
      ))}
    </div>
  );
}
