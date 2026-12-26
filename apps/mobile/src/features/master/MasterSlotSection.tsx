import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import * as Haptics from "expo-haptics";
import { T, part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";

interface MasterSlotSectionProps {
  readonly visible: boolean;
  readonly pane?: "screen" | "sidebar";
  readonly selectedThreadKey: string | null;
  readonly masterThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly derivedByMasterKey: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>;
  readonly orphanedDerived: ReadonlyArray<EnvironmentThreadShell>;
  readonly unreadBrainChangeCount: number;
  readonly provisioning: boolean;
  readonly onOpenPrimaryMaster: () => void;
  readonly onStartNewMasterSession: () => void;
  readonly onOpenMasterBrain: (options?: {
    readonly initialTab?: "brain" | "constitution" | "catalog" | "changes";
  }) => void;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onSettleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
}

function statusDotClassName(thread: EnvironmentThreadShell): string | null {
  const status = resolveThreadListRowStatus(thread);
  switch (status) {
    case "working":
    case "preparing":
      return "bg-adaptive-sky-600-400";
    case "approval":
    case "limited":
      return "bg-warning-foreground";
    case "input":
    case "action":
      return "bg-adaptive-indigo-600-300";
    case "failed":
      return "bg-danger-foreground";
    default:
      return null;
  }
}

export function MasterSlotSection(props: MasterSlotSectionProps) {
  const gt = useGT();
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [settlingKey, setSettlingKey] = useState<string | null>(null);

  if (!props.visible) return null;

  const sidebarPane = props.pane === "sidebar";
  const toggleExpanded = (key: string) => {
    void Haptics.selectionAsync();
    setExpandedKeys((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  const handleQuickSettle = async (thread: EnvironmentThreadShell) => {
    const key = scopedThreadKey(thread.environmentId, thread.id);
    if (settlingKey === key) return;
    void Haptics.selectionAsync();
    setSettlingKey(key);
    await props.onSettleThread(thread);
    setSettlingKey((current) => (current === key ? null : current));
  };

  return (
    <View className={cn("mb-2", sidebarPane ? "px-3 pt-1" : "px-4 pt-1")}>
      <View className="overflow-hidden rounded-2xl border border-border-subtle bg-grouped-card">
        <View className="flex-row items-center gap-2 border-b border-border-subtle px-3.5 py-2">
          <SymbolView
            name="brain"
            size={15}
            tintColorClassName="accent-primary-text"
            type="monochrome"
          />
          <Text className="min-w-0 flex-1 text-xs font-t3-bold tracking-wide text-foreground-muted uppercase">
            <T>Master</T>
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              props.unreadBrainChangeCount > 0
                ? gt`Open Master Brain, ${plural(
                    { count: props.unreadBrainChangeCount },
                    {
                      one: part`${{ count: props.unreadBrainChangeCount }} unread change`,
                      other: part`${{ count: props.unreadBrainChangeCount }} unread changes`,
                    },
                  )}`
                : gt`Open Master Brain`
            }
            onPress={() =>
              props.onOpenMasterBrain(
                props.unreadBrainChangeCount > 0 ? { initialTab: "changes" } : undefined,
              )
            }
            className="min-h-7 flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1 active:opacity-70"
          >
            <SymbolView
              name="doc.text"
              size={12}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
            <Text className="text-xs font-t3-medium text-foreground-muted">
              <T>Brain</T>
            </Text>
            {props.unreadBrainChangeCount > 0 ? (
              <View className="min-w-[16px] items-center justify-center rounded-full bg-primary px-1 py-0.5">
                <Text className="text-[10px] font-t3-bold text-primary-foreground">
                  {props.unreadBrainChangeCount > 9 ? "9+" : props.unreadBrainChangeCount}
                </Text>
              </View>
            ) : null}
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`New Master session`}
            disabled={props.provisioning}
            onPress={props.onStartNewMasterSession}
            className="size-7 items-center justify-center rounded-full bg-subtle active:opacity-70 disabled:opacity-40"
          >
            {props.provisioning ? (
              <AppActivityIndicator size="small" />
            ) : (
              <SymbolView
                name="plus"
                size={13}
                tintColorClassName="accent-icon"
                type="monochrome"
              />
            )}
          </Pressable>
        </View>

        {props.masterThreads.length === 0 ? (
          <RowPressable
            accessibilityRole="button"
            accessibilityLabel={gt`Open Master Assistant`}
            disabled={props.provisioning}
            onPress={props.onOpenPrimaryMaster}
            className="flex-row items-center gap-3 px-3.5 py-3"
          >
            <View className="size-8 items-center justify-center rounded-full bg-primary/10">
              <SymbolView
                name="brain"
                size={17}
                tintColorClassName="accent-primary-text"
                type="monochrome"
              />
            </View>
            <View className="min-w-0 flex-1">
              <Text className="text-sm font-t3-semibold text-foreground" numberOfLines={1}>
                <T>Master Assistant</T>
              </Text>
              <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                <T>Tap to start your persistent orchestrator session</T>
              </Text>
            </View>
            <SymbolView
              name="chevron.right"
              size={13}
              tintColorClassName="accent-chevron"
              type="monochrome"
            />
          </RowPressable>
        ) : (
          props.masterThreads.map((thread, index) => {
            const threadKey = scopedThreadKey(thread.environmentId, thread.id);
            const selected = threadKey === props.selectedThreadKey;
            const children = props.derivedByMasterKey.get(threadKey) ?? [];
            const hasSelectedChild = children.some(
              (child) => scopedThreadKey(child.environmentId, child.id) === props.selectedThreadKey,
            );
            const expanded = expandedKeys.has(threadKey) || hasSelectedChild;
            const dotClass = statusDotClassName(thread);

            return (
              <View key={threadKey} className={cn(index > 0 && "border-t border-border-subtle")}>
                <View className="flex-row items-center">
                  <RowPressable
                    accessibilityRole="button"
                    accessibilityLabel={thread.title || gt`Master Assistant`}
                    accessibilityState={{ selected }}
                    onPress={() => props.onSelectThread(thread)}
                    className={cn(
                      "min-h-[46px] flex-1 flex-row items-center gap-2.5 px-3.5 py-2.5",
                      selected && "bg-primary/10",
                    )}
                  >
                    <View
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        dotClass ?? (selected ? "bg-primary" : "bg-foreground-muted/35"),
                      )}
                    />
                    <Text
                      className={cn(
                        "min-w-0 flex-1 text-[15px]",
                        selected
                          ? "font-t3-bold text-primary-text"
                          : "font-t3-medium text-foreground",
                      )}
                      numberOfLines={1}
                    >
                      {thread.title || gt`Master Assistant`}
                    </Text>
                  </RowPressable>
                  {children.length > 0 ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        expanded
                          ? gt`Collapse delegated tasks`
                          : gt`Expand ${plural(
                              { count: children.length },
                              {
                                one: part`${{ count: children.length }} delegated task`,
                                other: part`${{ count: children.length }} delegated tasks`,
                              },
                            )}`
                      }
                      accessibilityState={{ expanded }}
                      onPress={() => toggleExpanded(threadKey)}
                      className="mr-2 min-h-8 flex-row items-center gap-1 rounded-full bg-subtle px-2 py-1 active:opacity-70"
                    >
                      <Text className="text-xs font-t3-medium text-foreground-muted tabular-nums">
                        {children.length}
                      </Text>
                      <SymbolView
                        name="chevron.down"
                        size={11}
                        tintColorClassName="accent-icon-muted"
                        type="monochrome"
                        style={{ transform: [{ rotate: expanded ? "0deg" : "-90deg" }] }}
                      />
                    </Pressable>
                  ) : null}
                </View>

                {expanded && children.length > 0 ? (
                  <View className="border-t border-border-subtle bg-screen/45 py-1">
                    {children.map((child) => {
                      const childKey = scopedThreadKey(child.environmentId, child.id);
                      const childSelected = childKey === props.selectedThreadKey;
                      const childDot = statusDotClassName(child);
                      const isSettling = settlingKey === childKey;
                      return (
                        <View key={childKey} className="flex-row items-center pr-2 pl-6">
                          <RowPressable
                            accessibilityRole="button"
                            accessibilityLabel={child.title}
                            accessibilityState={{ selected: childSelected }}
                            onPress={() => props.onSelectThread(child)}
                            className={cn(
                              "min-h-[38px] flex-1 flex-row items-center gap-2 rounded-lg px-2 py-1.5",
                              childSelected && "bg-primary/10",
                            )}
                          >
                            <View
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                childDot ?? "bg-foreground-muted/40",
                              )}
                            />
                            <Text
                              className={cn(
                                "min-w-0 flex-1 text-xs",
                                childSelected
                                  ? "font-t3-semibold text-primary-text"
                                  : "text-foreground-muted",
                              )}
                              numberOfLines={1}
                            >
                              {child.title}
                            </Text>
                            {child.activeWorkspace ? (
                              <View className="rounded-md bg-subtle px-1.5 py-0.5">
                                <Text
                                  className="text-[10px] font-t3-medium text-foreground-muted"
                                  numberOfLines={1}
                                >
                                  {child.activeWorkspace.name}
                                </Text>
                              </View>
                            ) : null}
                          </RowPressable>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={gt`Settle ${{ title: child.title }}`}
                            disabled={isSettling}
                            onPress={() => void handleQuickSettle(child)}
                            className="size-8 items-center justify-center rounded-full active:opacity-60 disabled:opacity-40"
                          >
                            {isSettling ? (
                              <AppActivityIndicator size="small" />
                            ) : (
                              <SymbolView
                                name="checkmark.circle"
                                size={15}
                                tintColorClassName="accent-icon-muted"
                                type="monochrome"
                              />
                            )}
                          </Pressable>
                        </View>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            );
          })
        )}

        {props.orphanedDerived.length > 0 ? (
          <View className="border-t border-border-subtle bg-screen/45 py-1">
            {props.orphanedDerived.map((child) => {
              const childKey = scopedThreadKey(child.environmentId, child.id);
              const childSelected = childKey === props.selectedThreadKey;
              const isSettling = settlingKey === childKey;
              return (
                <View key={childKey} className="flex-row items-center pr-2 pl-4">
                  <RowPressable
                    accessibilityRole="button"
                    accessibilityLabel={child.title}
                    onPress={() => props.onSelectThread(child)}
                    className={cn(
                      "min-h-[38px] flex-1 flex-row items-center gap-2 rounded-lg px-2 py-1.5",
                      childSelected && "bg-primary/10",
                    )}
                  >
                    <SymbolView
                      name="arrow.turn.left.up"
                      size={11}
                      tintColorClassName="accent-icon-muted"
                      type="monochrome"
                    />
                    <Text
                      className="min-w-0 flex-1 text-xs text-foreground-muted"
                      numberOfLines={1}
                    >
                      {child.title}
                    </Text>
                  </RowPressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Settle ${{ title: child.title }}`}
                    disabled={isSettling}
                    onPress={() => void handleQuickSettle(child)}
                    className="size-8 items-center justify-center rounded-full active:opacity-60 disabled:opacity-40"
                  >
                    <SymbolView
                      name="checkmark.circle"
                      size={15}
                      tintColorClassName="accent-icon-muted"
                      type="monochrome"
                    />
                  </Pressable>
                </View>
              );
            })}
          </View>
        ) : null}
      </View>
    </View>
  );
}
