import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  threadLinkCandidates,
  type ThreadLink,
  type ThreadReplyEmbed,
} from "@t3tools/shared/threadLinks";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import {
  SelectableMarkdownText,
  type NativeMarkdownTextStyle,
} from "../../native/SelectableMarkdownText";
import { useQuietThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";

export function ThreadReplyEmbedDrawer(props: {
  readonly environmentId: EnvironmentId;
  readonly link: ThreadLink & { readonly embed: ThreadReplyEmbed };
  readonly label?: string | undefined;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly onOpenThread: (target: {
    readonly environmentId: string;
    readonly threadId: string;
  }) => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);

  const candidates = threadLinkCandidates(props.link, props.environmentId);
  const targetRef = candidates[0] ?? scopeThreadRef(props.environmentId, props.link.threadId);
  const shell = useQuietThreadShell(targetRef);

  const messageQuery = useEnvironmentQuery(
    expanded
      ? orchestrationEnvironment.threadMessage({
          environmentId: targetRef.environmentId,
          input: {
            threadId: targetRef.threadId,
            ...(props.link.embed.messageId !== undefined
              ? { messageId: props.link.embed.messageId }
              : {}),
            ...(props.link.embed.itemId !== undefined ? { itemId: props.link.embed.itemId } : {}),
          },
        })
      : null,
  );

  const fetchedMessage = messageQuery.data?.message ?? null;
  const primaryTitle =
    props.label ?? fetchedMessage?.threadTitle ?? shell?.title ?? gt`Thread reply`;
  const secondaryTitle =
    props.label &&
    (fetchedMessage?.threadTitle ?? shell?.title) &&
    props.label !== (fetchedMessage?.threadTitle ?? shell?.title)
      ? (fetchedMessage?.threadTitle ?? shell?.title)
      : null;

  const openFullThread = () => {
    void Haptics.selectionAsync();
    props.onOpenThread({
      environmentId: String(targetRef.environmentId),
      threadId: String(targetRef.threadId),
    });
  };

  return (
    <View className="my-2 overflow-hidden rounded-2xl border border-border-subtle bg-grouped-card">
      <View className="flex-row items-center">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={primaryTitle}
          accessibilityState={{ expanded }}
          onPress={() => {
            void Haptics.selectionAsync();
            setExpanded((value) => !value);
          }}
          className="min-h-[42px] flex-1 flex-row items-center gap-2 px-3 py-2 active:opacity-70"
        >
          <SymbolView
            name="chevron.down"
            size={11}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
            style={{ transform: [{ rotate: expanded ? "0deg" : "-90deg" }] }}
          />
          <SymbolView
            name="bubble.left.and.bubble.right"
            size={14}
            tintColorClassName="accent-primary-text"
            type="monochrome"
          />
          <View className="min-w-0 flex-1">
            <Text className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
              {primaryTitle}
            </Text>
            {secondaryTitle ? (
              <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                {secondaryTitle}
              </Text>
            ) : null}
          </View>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open thread`}
          onPress={openFullThread}
          className="h-[42px] flex-row items-center gap-1 border-l border-border-subtle px-3 active:opacity-70"
        >
          <Text className="text-xs font-t3-medium text-primary-text">
            <T>Open</T>
          </Text>
          <SymbolView
            name="arrow.up.right"
            size={11}
            tintColorClassName="accent-primary-text"
            type="monochrome"
          />
        </Pressable>
      </View>

      {expanded ? (
        <View className="border-t border-border-subtle px-3.5 py-3">
          {messageQuery.isPending && !fetchedMessage ? (
            <View className="flex-row items-center gap-2 py-1">
              <AppActivityIndicator size="small" />
              <Text className="text-xs text-foreground-muted">
                <T>Loading reply…</T>
              </Text>
            </View>
          ) : fetchedMessage && fetchedMessage.text.trim().length > 0 ? (
            <SelectableMarkdownText markdown={fetchedMessage.text} textStyle={props.textStyle} />
          ) : (
            <Text className="text-xs text-foreground-muted">
              <T>Reply preview unavailable. Tap Open to view the full thread.</T>
            </Text>
          )}
        </View>
      ) : null}
    </View>
  );
}
