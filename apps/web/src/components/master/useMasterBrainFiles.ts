import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../ui/toast";

export function useMasterBrainFiles(input: {
  readonly environmentId: EnvironmentId;
  readonly masterRoot: string | undefined;
  readonly onAfterMutation: () => void;
}) {
  const gt = useGT();
  const writeFile = useAtomCommand(projectEnvironment.writeFile, {
    label: "master inspector create file",
  });
  const deleteFile = useAtomCommand(projectEnvironment.deleteFile, {
    label: "master inspector delete file",
  });

  const [saving, setSaving] = useState(false);
  const masterRoot = input.masterRoot;

  const notifySaved = () => {
    input.onAfterMutation();
  };

  const createFile = (relativePath: string, contents: string, onDone: () => void) => {
    if (!masterRoot) return;
    setSaving(true);
    void writeFile({
      environmentId: input.environmentId,
      input: { cwd: masterRoot, relativePath, contents },
    })
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          toastManager.add({
            type: "error",
            title: gt`Could not create file`,
            description: thrownErrorMessage(squashAtomCommandFailure(result)),
          });
          return;
        }
        notifySaved();
        onDone();
      })
      .finally(() => {
        setSaving(false);
      });
  };

  const removeFile = (relativePath: string, displayName: string, onDone: () => void) => {
    if (!masterRoot) return;
    void (
      requestConfirmDialog(gt`Delete "${displayName}"? This removes ${relativePath} from Master.`, {
        variant: "destructive",
      }) ?? Promise.resolve(true)
    ).then((confirmed) => {
      if (!confirmed) return;
      setSaving(true);
      void deleteFile({
        environmentId: input.environmentId,
        input: { cwd: masterRoot, relativePath },
      })
        .then((result) => {
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            toastManager.add({
              type: "error",
              title: gt`Could not delete file`,
              description: thrownErrorMessage(squashAtomCommandFailure(result)),
            });
            return;
          }
          toastManager.add({ type: "success", title: gt`Deleted` });
          notifySaved();
          onDone();
        })
        .finally(() => {
          setSaving(false);
        });
    });
  };

  return {
    saving,
    notifySaved,
    createFile,
    removeFile,
  };
}
