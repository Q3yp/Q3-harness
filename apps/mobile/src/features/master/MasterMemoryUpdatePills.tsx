import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { Chip } from "../../components/ui/Chip";
import type { MasterMemoryUpdate } from "./masterHelpers";

export function MasterMemoryUpdatePills(props: {
  readonly environmentId: EnvironmentId;
  readonly updates: ReadonlyArray<MasterMemoryUpdate>;
}) {
  const gt = useGT();
  const navigation = useNavigation();

  if (props.updates.length === 0) return null;

  const visible = props.updates.slice(0, 3);
  const overflowCount = props.updates.length - visible.length;

  const openBrainForUpdate = (update: MasterMemoryUpdate) => {
    const initialTab =
      update.section === "workflows" || update.section === "subagents" ? "catalog" : "brain";
    navigation.navigate("MasterBrain", {
      environmentId: String(props.environmentId),
      initialTab,
      initialFilePath: update.filePath,
    });
  };

  return (
    <View className="mt-2 flex-row flex-wrap items-center gap-1.5">
      {visible.map((update) => {
        const label =
          update.kind === "persona"
            ? gt`Updated SOUL.md`
            : update.kind === "principles"
              ? gt`Updated AGENT.md`
              : update.kind === "user"
                ? gt`Updated USER.md`
                : update.kind === "interactions"
                  ? gt`Updated INTERACTIONS.md`
                  : update.kind === "index"
                    ? gt`Updated MEMORY.md`
                    : update.kind === "workflow"
                      ? gt`Updated workflow`
                      : update.kind === "subagent"
                        ? gt`Updated subagent`
                        : gt`Updated ${{ note: update.noteTitle ?? update.filePath }}`;
        return (
          <Chip
            key={update.filePath}
            size="small"
            icon="brain"
            label={label}
            onPress={() => openBrainForUpdate(update)}
          />
        );
      })}
      {overflowCount > 0 ? (
        <Chip
          size="small"
          icon="doc.text"
          label={gt`+${{ count: overflowCount }} more`}
          onPress={() =>
            navigation.navigate("MasterBrain", {
              environmentId: String(props.environmentId),
              initialTab: "changes",
            })
          }
        />
      ) : null}
    </View>
  );
}
