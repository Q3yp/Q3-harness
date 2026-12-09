import { T, useGT } from "gt-react";
import { ArrowLeftIcon, FileDiffIcon, MoonIcon, PlusIcon } from "lucide-react";

import type { MasterBrainSection } from "~/rightPanelStore";
import { Button } from "../ui/button";
import type { MasterCatalogKind } from "./MasterCatalogSection";

export function MasterBrainToolbar(props: {
  readonly activeSection: MasterBrainSection;
  readonly showBackButton: boolean;
  readonly showChangesAction: boolean;
  readonly showRunDreamAction: boolean;
  readonly showNewMemoryAction: boolean;
  readonly showNewCatalogAction: boolean;
  readonly onBack: () => void;
  readonly onOpenChanges: () => void;
  readonly onTriggerDream: () => void;
  readonly onNewMemory: () => void;
  readonly onNewCatalog: (kind: MasterCatalogKind) => void;
}) {
  const gt = useGT();
  const hasToolbarActions =
    props.showBackButton ||
    props.showChangesAction ||
    props.showRunDreamAction ||
    props.showNewMemoryAction ||
    props.showNewCatalogAction;

  if (!hasToolbarActions) return null;

  const catalogKind: MasterCatalogKind | null =
    props.showNewCatalogAction &&
    (props.activeSection === "subagents" || props.activeSection === "workflows")
      ? props.activeSection
      : null;

  return (
    <div
      className="flex shrink-0 items-center justify-between gap-2 border-b border-border/65 px-3 py-1.5"
      data-master-brain-toolbar
    >
      <div className="flex min-w-0 items-center gap-1">
        {props.showBackButton ? (
          <Button variant="ghost-muted" size="xs" onClick={props.onBack} aria-label={gt`Back`}>
            <ArrowLeftIcon aria-hidden />
            <span>
              <T>Back</T>
            </span>
          </Button>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {props.showChangesAction ? (
          <Button variant="ghost-muted" size="xs" onClick={props.onOpenChanges}>
            <FileDiffIcon aria-hidden />
            <span>
              <T>Changes</T>
            </span>
          </Button>
        ) : null}

        {props.showRunDreamAction ? (
          <Button
            variant="ghost-muted"
            size="xs"
            onClick={props.onTriggerDream}
            aria-label={gt`Run Dream consolidation`}
          >
            <MoonIcon aria-hidden />
            <span>
              <T>Run Dream</T>
            </span>
          </Button>
        ) : null}

        {props.showNewMemoryAction ? (
          <Button
            variant="ghost-muted"
            size="icon-xs"
            onClick={props.onNewMemory}
            aria-label={gt`New memory note`}
          >
            <PlusIcon aria-hidden />
          </Button>
        ) : null}

        {catalogKind !== null ? (
          <Button
            variant="ghost-muted"
            size="icon-xs"
            onClick={() => props.onNewCatalog(catalogKind)}
            aria-label={catalogKind === "subagents" ? gt`New custom agent` : gt`New workflow`}
          >
            <PlusIcon aria-hidden />
          </Button>
        ) : null}
      </div>
    </div>
  );
}
