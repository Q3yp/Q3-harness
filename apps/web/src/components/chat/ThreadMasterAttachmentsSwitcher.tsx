import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MasterCatalogSlug } from "@t3tools/contracts/master";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT } from "gt-react";
import { BotIcon, CheckIcon, WorkflowIcon, XIcon } from "lucide-react";
import { memo, useState } from "react";

import { useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import { cn } from "~/lib/utils";
import { useEnvironmentMasterCatalog } from "~/state/master";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { toastManager } from "../ui/toast";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

interface ThreadMasterAttachmentsSwitcherProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isServerThread: boolean;
  readonly draftId?: DraftId | undefined;
  readonly attachedWorkflows: ReadonlyArray<MasterCatalogSlug>;
  readonly attachedSubagents: ReadonlyArray<MasterCatalogSlug>;
  readonly subagentProfile?: MasterCatalogSlug | null | undefined;
}

export const ThreadMasterAttachmentsSwitcher = memo(function ThreadMasterAttachmentsSwitcher({
  environmentId,
  threadId,
  isServerThread,
  draftId,
  attachedWorkflows,
  attachedSubagents,
  subagentProfile,
}: ThreadMasterAttachmentsSwitcherProps) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { workflows, subagents } = useEnvironmentMasterCatalog(
    environmentId,
    "attachments-switcher",
  );
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const [isUpdating, setIsUpdating] = useState(false);

  const totalAttached = attachedWorkflows.length + attachedSubagents.length;
  if (workflows.length === 0 && subagents.length === 0 && totalAttached === 0 && !subagentProfile) {
    return null;
  }

  const disabled = (isServerThread && !canOperate) || isUpdating;

  const applyAttachments = async (next: {
    readonly attachedWorkflows: ReadonlyArray<MasterCatalogSlug>;
    readonly attachedSubagents: ReadonlyArray<MasterCatalogSlug>;
  }) => {
    if (!isServerThread) {
      if (draftId) {
        setDraftThreadContext(draftId, {
          attachedWorkflows: next.attachedWorkflows,
          attachedSubagents: next.attachedSubagents,
        });
      }
      return;
    }
    setIsUpdating(true);
    const result = await updateThreadMetadata({
      environmentId,
      input: {
        threadId,
        attachedWorkflows: next.attachedWorkflows,
        attachedSubagents: next.attachedSubagents,
      },
    });
    setIsUpdating(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Failed to update workflows and agents`,
        description: error instanceof Error ? error.message : gt`An error occurred.`,
      });
    }
  };

  const toggleWorkflow = (slug: MasterCatalogSlug) => {
    const exists = attachedWorkflows.includes(slug);
    const nextWorkflows = exists
      ? attachedWorkflows.filter((item) => item !== slug)
      : [...attachedWorkflows, slug];
    void applyAttachments({
      attachedWorkflows: nextWorkflows,
      attachedSubagents,
    });
  };

  const toggleSubagent = (slug: MasterCatalogSlug) => {
    const exists = attachedSubagents.includes(slug);
    const nextSubagents = exists
      ? attachedSubagents.filter((item) => item !== slug)
      : [...attachedSubagents, slug];
    void applyAttachments({
      attachedWorkflows,
      attachedSubagents: nextSubagents,
    });
  };

  const workflowBySlug = new Map(workflows.map((entry) => [entry.slug, entry.name]));
  const subagentBySlug = new Map(subagents.map((entry) => [entry.slug, entry.name]));

  const summaryNames = [
    ...attachedWorkflows.map((slug) => workflowBySlug.get(slug) ?? slug),
    ...attachedSubagents.map((slug) => subagentBySlug.get(slug) ?? slug),
  ];

  const triggerLabel =
    summaryNames.length === 0
      ? subagentProfile
        ? (subagentBySlug.get(subagentProfile) ?? subagentProfile)
        : gt`Workflows & agents`
      : summaryNames.length === 1
        ? summaryNames[0]!
        : `${summaryNames[0]!} +${summaryNames.length - 1}`;

  return (
    <Menu>
      <MenuTrigger disabled={disabled} render={<ThreadDetailsControl part="select" />}>
        <WorkflowIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
        <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
          {triggerLabel}
        </span>
      </MenuTrigger>
      <MenuPopup align="end" className="w-64">
        {subagentProfile ? (
          <>
            <MenuGroup>
              <MenuGroupLabel>
                <T>Active agent profile</T>
              </MenuGroupLabel>
              <div className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground">
                <BotIcon className="size-3.5 shrink-0" aria-hidden />
                <span className="truncate font-medium text-foreground">
                  {subagentBySlug.get(subagentProfile) ?? subagentProfile}
                </span>
              </div>
            </MenuGroup>
            {workflows.length > 0 || subagents.length > 0 ? <MenuSeparator /> : null}
          </>
        ) : null}

        {workflows.length > 0 ? (
          <MenuGroup>
            <MenuGroupLabel>
              <T>Workflows</T>
            </MenuGroupLabel>
            {workflows.map((workflow) => {
              const attached = attachedWorkflows.includes(workflow.slug);
              return (
                <MenuItem
                  key={workflow.slug}
                  closeOnClick={false}
                  onClick={() => toggleWorkflow(workflow.slug)}
                >
                  <WorkflowIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-medium">{workflow.name}</div>
                    {workflow.description ? (
                      <div className="truncate text-2xs text-muted-foreground">
                        {workflow.description}
                      </div>
                    ) : null}
                  </div>
                  {attached ? <CheckIcon className="size-3.5 shrink-0 text-primary" /> : null}
                </MenuItem>
              );
            })}
          </MenuGroup>
        ) : null}

        {workflows.length > 0 && subagents.length > 0 ? <MenuSeparator /> : null}

        {subagents.length > 0 ? (
          <MenuGroup>
            <MenuGroupLabel>
              <T>Custom agents</T>
            </MenuGroupLabel>
            {subagents.map((agent) => {
              const attached = attachedSubagents.includes(agent.slug);
              return (
                <MenuItem
                  key={agent.slug}
                  closeOnClick={false}
                  onClick={() => toggleSubagent(agent.slug)}
                >
                  <BotIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-medium">{agent.name}</div>
                    {agent.description ? (
                      <div className="truncate text-2xs text-muted-foreground">
                        {agent.description}
                      </div>
                    ) : null}
                  </div>
                  {attached ? <CheckIcon className="size-3.5 shrink-0 text-primary" /> : null}
                </MenuItem>
              );
            })}
          </MenuGroup>
        ) : null}

        {totalAttached > 0 ? (
          <>
            <MenuSeparator />
            <MenuItem
              onClick={() =>
                void applyAttachments({
                  attachedWorkflows: [],
                  attachedSubagents: [],
                })
              }
            >
              <XIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="text-xs">
                <T>Clear attachments</T>
              </span>
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
});
