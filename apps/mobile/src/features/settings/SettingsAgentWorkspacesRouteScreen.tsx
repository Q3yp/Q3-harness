import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

function EnvironmentAgentWorkspacesSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly showEnvironmentHeader: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const canWriteSettings = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const registerWorkspace = useAtomCommand(filesystemEnvironment.registerAgentWorkspace, {
    reportFailure: false,
  });
  const unregisterWorkspace = useAtomCommand(filesystemEnvironment.unregisterAgentWorkspace, {
    reportFailure: false,
  });

  const workspacesQuery = useEnvironmentQuery(
    filesystemEnvironment.listAgentWorkspaces({
      environmentId: props.environmentId,
      input: {},
    }),
  );

  const [newPath, setNewPath] = useState("");
  const [registering, setRegistering] = useState(false);
  const [unregisteringPath, setUnregisteringPath] = useState<string | null>(null);
  const [updatingDream, setUpdatingDream] = useState(false);

  const autoDreamEnabled = serverConfig?.settings.masterAutoDreamEnabled === true;
  const workspaces = workspacesQuery.data?.workspaces ?? [];
  const errors = workspacesQuery.data?.errors ?? [];

  const handleToggleAutoDream = async (value: boolean) => {
    if (!canWriteSettings || updatingDream) return;
    setUpdatingDream(true);
    const result = await updateSettings({
      environmentId: props.environmentId,
      input: { patch: { masterAutoDreamEnabled: value } },
    });
    setUpdatingDream(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Could not update setting`,
        errorDisplayMessage(error, m) ?? gt`Please try again.`,
      );
    }
  };

  const handleRegister = async () => {
    const trimmed = newPath.trim();
    if (!trimmed || registering) return;
    setRegistering(true);
    const result = await registerWorkspace({
      environmentId: props.environmentId,
      input: { path: trimmed },
    });
    setRegistering(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Could not register workspace`,
          errorDisplayMessage(error, m) ?? gt`Check the folder path and try again.`,
        );
      }
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setNewPath("");
  };

  const handleUnregister = (name: string, path: string) => {
    if (unregisteringPath !== null) return;
    Dialog.confirm({
      title: gt`Unregister ${{ workspace: name }}?`,
      message: gt`Files on disk will not be deleted. Threads will no longer list this Agent Workspace.`,
      confirmText: gt`Unregister`,
      destructive: true,
      onConfirm: async () => {
        setUnregisteringPath(path);
        const result = await unregisterWorkspace({
          environmentId: props.environmentId,
          input: { path },
        });
        setUnregisteringPath(null);
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          Dialog.alert(
            gt`Could not unregister workspace`,
            errorDisplayMessage(error, m) ?? gt`Please try again.`,
          );
        }
      },
    });
  };

  return (
    <View className="gap-4">
      {props.showEnvironmentHeader ? (
        <Text className="px-1 text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
          {props.environmentLabel}
        </Text>
      ) : null}

      <SettingsSection title={gt`Master Assistant`}>
        <SettingsSwitchRow
          label={gt`Master Auto-Dream`}
          subtitle={gt`Automatically consolidate recent Master turns into long-term memory during idle windows.`}
          value={autoDreamEnabled}
          disabled={!canWriteSettings || updatingDream}
          onValueChange={(value) => void handleToggleAutoDream(value)}
        />
        <ListActionRow
          icon="brain"
          label={gt`Open Master Brain`}
          description={gt`Inspect Brain files, Constitution, Catalog, and Dream history`}
          onPress={() =>
            navigation.navigate("MasterBrain", {
              environmentId: String(props.environmentId),
            })
          }
        />
      </SettingsSection>

      <SettingsSection title={gt`Agent Workspaces`}>
        {workspacesQuery.isPending && workspacesQuery.data === undefined ? (
          <View className="flex-row items-center gap-2 px-4 py-3.5">
            <AppActivityIndicator size="small" />
            <Text className="text-sm text-foreground-muted">
              <T>Loading workspaces…</T>
            </Text>
          </View>
        ) : workspaces.length === 0 ? (
          <View className="px-4 py-3.5">
            <Text className="text-sm text-foreground-muted">
              <T>No Agent Workspaces registered on this environment yet.</T>
            </Text>
          </View>
        ) : (
          workspaces.map((workspace, index) => (
            <View
              key={workspace.path}
              className={
                index > 0
                  ? "flex-row items-center gap-3 border-t border-border-subtle px-4 py-3"
                  : "flex-row items-center gap-3 px-4 py-3"
              }
            >
              <SymbolView
                name="cube"
                size={18}
                tintColorClassName="accent-primary-text"
                type="monochrome"
              />
              <View className="min-w-0 flex-1">
                <Text className="text-base font-t3-medium text-foreground" numberOfLines={1}>
                  {workspace.name}
                </Text>
                {workspace.description ? (
                  <Text className="text-xs text-foreground-muted" numberOfLines={2}>
                    {workspace.description}
                  </Text>
                ) : null}
                <Text className="mt-0.5 text-2xs text-foreground-subtle" numberOfLines={1}>
                  {workspace.path}
                </Text>
              </View>
              {canWriteSettings ? (
                <Button
                  label={unregisteringPath === workspace.path ? gt`Removing…` : gt`Remove`}
                  tone="secondary"
                  size="compact"
                  disabled={unregisteringPath !== null}
                  onPress={() => handleUnregister(workspace.name, workspace.path)}
                />
              ) : null}
            </View>
          ))
        )}
      </SettingsSection>

      {errors.length > 0 ? (
        <View className="rounded-2xl border border-warning/30 bg-warning/10 p-3.5">
          <Text className="text-xs font-t3-bold text-warning-foreground">
            <T>Workspace registration issues</T>
          </Text>
          {errors.map((message) => (
            <Text key={message} className="mt-1 text-xs text-foreground-muted">
              {message}
            </Text>
          ))}
        </View>
      ) : null}

      {canWriteSettings ? (
        <View className="gap-2.5 rounded-2xl border border-border-subtle bg-grouped-card p-3.5">
          <Text className="text-sm font-t3-medium text-foreground">
            <T>Register Agent Workspace</T>
          </Text>
          <Text className="text-xs text-foreground-muted">
            <T>Enter the folder path containing a workspace AGENTS.md file on this host.</T>
          </Text>
          <TextInput
            value={newPath}
            onChangeText={setNewPath}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            placeholder={gt`/path/to/workspace`}
            placeholderTextColorClassName="accent-placeholder"
            className="rounded-xl border border-border-subtle bg-screen px-3 py-2.5 text-sm text-foreground"
            style={{
              fontFamily: Platform.select({
                ios: "Menlo",
                android: "monospace",
                default: "monospace",
              }),
            }}
          />
          <View className="flex-row justify-end">
            <Button
              label={registering ? gt`Registering…` : gt`Register`}
              tone="primary"
              size="compact"
              disabled={registering || newPath.trim().length === 0}
              onPress={() => void handleRegister()}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

export function SettingsAgentWorkspacesRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();

  return (
    <SettingsScreen title={gt`Workspaces & Master`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 24 }}
      >
        {selectedTargets.length === 0 ? (
          <EmptyState
            title={gt`No connected environments`}
            detail={gt`Connect an environment to manage Agent Workspaces and Master Auto-Dream.`}
          />
        ) : (
          selectedTargets.map((target) => (
            <EnvironmentAgentWorkspacesSection
              key={target.environmentId}
              environmentId={target.environmentId}
              environmentLabel={target.label}
              showEnvironmentHeader={selectedTargets.length > 1}
            />
          ))
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
