import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, ScrollView, TextInput, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

export interface MasterBrainFileTarget {
  readonly relativePath: string;
  readonly title: string;
  readonly canDelete?: boolean;
  readonly initialEdit?: boolean;
}

export function MasterBrainFileSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly masterWorkspaceRoot: string;
  readonly target: MasterBrainFileTarget;
  readonly onClose: () => void;
  readonly onSavedOrDeleted?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const markdownStyles = useMarkdownPreviewStyles();
  const canWrite = useEnvironmentScope(props.environmentId, AuthFilesystemWriteScope);
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const deleteFile = useAtomCommand(projectEnvironment.deleteFile, { reportFailure: false });

  const fileQuery = useEnvironmentQuery(
    projectEnvironment.readFile({
      environmentId: props.environmentId,
      input: {
        cwd: props.masterWorkspaceRoot,
        relativePath: props.target.relativePath,
      },
    }),
  );

  const serverContents = fileQuery.data?.contents ?? "";
  const isReadOnlyFile = fileQuery.data?.readOnly === true;
  const editable = canWrite && !isReadOnlyFile;

  const [mode, setMode] = useState<"preview" | "edit">(
    props.target.initialEdit && editable ? "edit" : "preview",
  );
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const effectiveText = draft ?? serverContents;
  const isDirty = draft !== null && draft !== serverContents;

  const confirmAndClose = () => {
    if (!isDirty) {
      props.onClose();
      return;
    }
    Dialog.confirm({
      title: gt`Discard unsaved changes?`,
      message: gt`Your edits to ${{ file: props.target.title }} have not been saved.`,
      confirmText: gt`Discard`,
      destructive: true,
      onConfirm: () => {
        setDraft(null);
        props.onClose();
      },
    });
  };

  const handleSave = async () => {
    if (!editable || saving || !isDirty) return;
    setSaving(true);
    const result = await writeFile({
      environmentId: props.environmentId,
      input: {
        cwd: props.masterWorkspaceRoot,
        relativePath: props.target.relativePath,
        contents: effectiveText,
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Could not save file`,
          errorDisplayMessage(error, m) ?? gt`Please try again.`,
        );
      }
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setDraft(null);
    props.onSavedOrDeleted?.();
  };

  const handleDelete = () => {
    if (!editable || !props.target.canDelete || deleting) return;
    Dialog.confirm({
      title: gt`Delete ${{ file: props.target.title }}?`,
      message: gt`This removes the file from your Master workspace.`,
      confirmText: gt`Delete`,
      destructive: true,
      onConfirm: async () => {
        setDeleting(true);
        const result = await deleteFile({
          environmentId: props.environmentId,
          input: {
            cwd: props.masterWorkspaceRoot,
            relativePath: props.target.relativePath,
          },
        });
        setDeleting(false);
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            Dialog.alert(
              gt`Could not delete file`,
              errorDisplayMessage(error, m) ?? gt`Please try again.`,
            );
          }
          return;
        }
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        props.onSavedOrDeleted?.();
        props.onClose();
      },
    });
  };

  return (
    <Sheet title={props.target.title} onClose={confirmAndClose}>
      <View className="flex-1 bg-sheet">
        <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
          {editable ? (
            <SegmentedControl
              size="compact"
              selected={mode}
              onSelect={(value) => {
                if (value === "edit" && draft === null) {
                  setDraft(serverContents);
                }
                setMode(value);
              }}
              options={[
                { value: "preview", label: gt`Preview` },
                { value: "edit", label: gt`Edit` },
              ]}
              className="w-[168px]"
            />
          ) : (
            <Text className="text-xs font-t3-medium text-foreground-muted">
              <T>Read-only</T>
            </Text>
          )}
          <View className="flex-row items-center gap-2">
            {editable && props.target.canDelete ? (
              <Button
                label={deleting ? gt`Deleting…` : gt`Delete`}
                tone="danger"
                size="compact"
                disabled={deleting || saving}
                onPress={handleDelete}
              />
            ) : null}
            {editable ? (
              <Button
                label={saving ? gt`Saving…` : gt`Save`}
                tone="primary"
                size="compact"
                disabled={!isDirty || saving || deleting}
                onPress={() => void handleSave()}
              />
            ) : null}
          </View>
        </View>

        {fileQuery.isPending && fileQuery.data === undefined ? (
          <View className="flex-1 items-center justify-center gap-2 py-12">
            <AppActivityIndicator size="small" />
            <Text className="text-sm text-foreground-muted">
              <T>Loading file…</T>
            </Text>
          </View>
        ) : mode === "edit" && editable ? (
          <ScrollView
            className="flex-1"
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="flex-grow p-4"
          >
            <TextInput
              value={effectiveText}
              onChangeText={(value) => setDraft(value)}
              multiline
              textAlignVertical="top"
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              placeholder={gt`Write Markdown content…`}
              placeholderTextColorClassName="accent-placeholder"
              className="min-h-[360px] flex-1 rounded-2xl border border-border-subtle bg-grouped-card p-3.5 text-sm leading-6 text-foreground"
              style={{
                fontFamily: Platform.select({
                  ios: "Menlo",
                  android: "monospace",
                  default: "monospace",
                }),
              }}
            />
          </ScrollView>
        ) : (
          <ScrollView
            className="flex-1"
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="p-4 pb-10"
          >
            {effectiveText.trim().length > 0 ? (
              <SelectableMarkdownText
                markdown={effectiveText}
                textStyle={markdownStyles.nativeTextStyle}
              />
            ) : (
              <Text className="text-sm text-foreground-muted">
                <T>This file is currently empty. Switch to Edit to add content.</T>
              </Text>
            )}
          </ScrollView>
        )}
      </View>
    </Sheet>
  );
}
