import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 106 / 62;
  return (
    <Svg
      accessibilityLabel="Q3"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="4 36.5 106 62"
    >
      <ThemedPath
        fillRule="evenodd"
        d="M31 36.5C16.364 36.5 4.5 49.26 4.5 65C4.5 80.74 16.364 93.5 31 93.5C36.4 93.5 41.42 91.76 45.6 88.78L50.8 94.3C52.1 95.68 54.26 95.74 55.64 94.44L59.4 90.88C60.78 89.58 60.84 87.42 59.54 86.04L53.88 80.04C56.18 75.6 57.5 70.48 57.5 65C57.5 49.26 45.636 36.5 31 36.5ZM31 48C39.008 48 45.5 55.611 45.5 65C45.5 74.389 39.008 82 31 82C22.992 82 16.5 74.389 16.5 65C16.5 55.611 22.992 48 31 48Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      <ThemedPath
        fillRule="nonzero"
        d="M86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
