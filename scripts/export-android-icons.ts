#!/usr/bin/env node

// Android masks a 72dp safe area inside 108dp; full-bleed backgrounds and a separate wordmark avoid double silhouettes/cropping.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import sharp from "sharp";

const ADAPTIVE_CANVAS = 432;
const NOTIFICATION_CANVAS = 96;
const SPLASH_ICON_CANVAS = 512;
const Q3_SOURCE_RELATIVE = "assets/q3harness/q3harness-ios-1024.png";
const OUTPUT_DIRECTORY = "apps/mobile/assets";

// Matches apps/mobile/src/components/T3Wordmark.tsx ("Q3" vector glyph).
const Q3_Q_PATH =
  "M31 36.5C16.364 36.5 4.5 49.26 4.5 65C4.5 80.74 16.364 93.5 31 93.5C36.4 93.5 41.42 91.76 45.6 88.78L50.8 94.3C52.1 95.68 54.26 95.74 55.64 94.44L59.4 90.88C60.78 89.58 60.84 87.42 59.54 86.04L53.88 80.04C56.18 75.6 57.5 70.48 57.5 65C57.5 49.26 45.636 36.5 31 36.5ZM31 48C39.008 48 45.5 55.611 45.5 65C45.5 74.389 39.008 82 31 82C22.992 82 16.5 74.389 16.5 65C16.5 55.611 22.992 48 31 48Z";
const Q3_THREE_PATH =
  "M86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z";
const Q3_BOUNDS = { x: 4.5, y: 36.5, width: 105.425, height: 59.24 };

export class AndroidIconRenderError extends Schema.TaggedError<AndroidIconRenderError>()(
  "AndroidIconRenderError",
  { layer: Schema.String, cause: Schema.Defect() },
) {}

const renderMonochromeMark = (
  layer: string,
  size: number,
  widthFraction: number,
  fill = "#FFFFFF",
) => {
  const scale = (size * widthFraction) / Q3_BOUNDS.width;
  const tx = (size - Q3_BOUNDS.width * scale) / 2 - Q3_BOUNDS.x * scale;
  const ty = (size - Q3_BOUNDS.height * scale) / 2 - Q3_BOUNDS.y * scale;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" fill="none"><g transform="translate(${tx.toFixed(3)} ${ty.toFixed(3)}) scale(${scale.toFixed(4)})"><path fill-rule="evenodd" d="${Q3_Q_PATH}" fill="${fill}"/><path fill-rule="nonzero" d="${Q3_THREE_PATH}" fill="${fill}"/></g></svg>`;
  return Effect.tryPromise({
    try: () => sharp(Buffer.from(svg), { density: 300 }).resize(size, size).png().toBuffer(),
    catch: (cause) => new AndroidIconRenderError({ layer, cause }),
  });
};

const renderQ3AdaptiveForeground = Effect.fn("androidIcons.renderQ3AdaptiveForeground")(function* (
  sourcePath: string,
  size: number,
) {
  // Fit Q3 artwork comfortably inside Android's 72dp adaptive safe zone (66.7% of 108dp canvas)
  // with a soft circular alpha vignette so launcher parallax never shows hard square edges.
  const insetSize = Math.round(size * 0.78);
  const offset = Math.round((size - insetSize) / 2);
  const vignetteMask = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${insetSize}" height="${insetSize}" viewBox="0 0 ${insetSize} ${insetSize}">
      <defs>
        <radialGradient id="fade" cx="50%" cy="50%" r="50%">
          <stop offset="78%" stop-color="white" stop-opacity="1"/>
          <stop offset="100%" stop-color="white" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="${insetSize}" height="${insetSize}" fill="url(#fade)"/>
    </svg>`,
  );
  return yield* Effect.tryPromise({
    try: async () => {
      const scaled = await sharp(sourcePath)
        .resize(insetSize, insetSize, { fit: "cover" })
        .ensureAlpha()
        .composite([{ input: vignetteMask, blend: "dest-in" }])
        .png()
        .toBuffer();
      return sharp({
        create: {
          width: size,
          height: size,
          channels: 4,
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        },
      })
        .composite([{ input: scaled, left: offset, top: offset }])
        .png()
        .toBuffer();
    },
    catch: (cause) => new AndroidIconRenderError({ layer: "foreground", cause }),
  });
});

const renderVariantBackground = (
  layer: string,
  size: number,
  stops: readonly [string, string, string],
) => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <defs>
      <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="${stops[0]}"/>
        <stop offset="55%" stop-color="${stops[1]}"/>
        <stop offset="100%" stop-color="${stops[2]}"/>
      </linearGradient>
    </defs>
    <rect width="${size}" height="${size}" fill="url(#bg)"/>
  </svg>`;
  return Effect.tryPromise({
    try: () => sharp(Buffer.from(svg), { density: 300 }).resize(size, size).png().toBuffer(),
    catch: (cause) => new AndroidIconRenderError({ layer, cause }),
  });
};

const renderSplashIcon = (sourcePath: string, size: number) => {
  const radius = Math.round(size * 0.22);
  const roundedMask = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
      <rect width="${size}" height="${size}" rx="${radius}" ry="${radius}" fill="white"/>
    </svg>`,
  );
  return Effect.tryPromise({
    try: () =>
      sharp(sourcePath)
        .resize(size, size, { fit: "cover" })
        .ensureAlpha()
        .composite([{ input: roundedMask, blend: "dest-in" }])
        .png()
        .toBuffer(),
    catch: (cause) => new AndroidIconRenderError({ layer: "splash-icon", cause }),
  });
};

const exportAndroidIcons = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "..");
  const q3Source = path.join(repositoryRoot, Q3_SOURCE_RELATIVE);

  const outputs = [
    ["android-icon-foreground.png", yield* renderQ3AdaptiveForeground(q3Source, ADAPTIVE_CANVAS)],
    ["android-icon-mark.png", yield* renderMonochromeMark("mark", ADAPTIVE_CANVAS, 0.48)],
    [
      "android-notification-icon.png",
      yield* renderMonochromeMark("notification", NOTIFICATION_CANVAS, 0.72),
    ],
    ["android-splash-icon.png", yield* renderSplashIcon(q3Source, SPLASH_ICON_CANVAS)],
    [
      "android-icon-background-dev.png",
      yield* renderVariantBackground("dev-background", ADAPTIVE_CANVAS, [
        "#152D52",
        "#1E4580",
        "#0C1930",
      ]),
    ],
    [
      "android-icon-background-nightly.png",
      yield* renderVariantBackground("nightly-background", ADAPTIVE_CANVAS, [
        "#161238",
        "#251C57",
        "#0C0A1E",
      ]),
    ],
  ] as const;

  for (const [name, contents] of outputs) {
    yield* fs.writeFile(path.join(repositoryRoot, OUTPUT_DIRECTORY, name), contents);
    yield* Console.log(`wrote ${OUTPUT_DIRECTORY}/${name}`);
  }
});

if (import.meta.main) {
  exportAndroidIcons.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
