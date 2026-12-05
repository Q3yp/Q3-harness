import {
  createLiveThinkingController,
  LIVE_THINKING_CLEAR_MS,
} from "@t3tools/client-runtime/work-log/live-thinking";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

const INLINE_MARKDOWN_TOKEN = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*/g;

function normalizeStreamingInlineMarkdown(source: string): string {
  let result = source.replace(/(^|\s)(?:\*{1,2}|~~)$/, "$1");
  const backticks = result.match(/`/g)?.length ?? 0;
  if (backticks % 2 === 1) {
    result = result.endsWith("`") ? result.slice(0, -1) : `${result}\``;
  }
  return result;
}

/**
 * Renders inline thought formatting (`code`, **bold**, *italic*, ~~strike~~) without
 * interactive links or buttons so it stays valid inside the live work row's disclosure button
 * while matching expanded Thought markdown styling via `.chat-markdown`.
 */
function renderInlineThoughtMarkdown(source: string): ReactNode {
  const normalized = normalizeStreamingInlineMarkdown(source);
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let tokenIndex = 0;
  INLINE_MARKDOWN_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_MARKDOWN_TOKEN.exec(normalized)) !== null) {
    if (match.index > cursor) {
      nodes.push(normalized.slice(cursor, match.index));
    }
    const key = `t${tokenIndex++}`;
    if (match[1] !== undefined) {
      nodes.push(<code key={key}>{match[1]}</code>);
    } else if (match[2] !== undefined) {
      nodes.push(<strong key={key}>{match[2]}</strong>);
    } else if (match[3] !== undefined) {
      nodes.push(<del key={key}>{match[3]}</del>);
    } else if (match[4] !== undefined) {
      nodes.push(<em key={key}>{match[4]}</em>);
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < normalized.length) {
    nodes.push(normalized.slice(cursor));
  }
  return nodes;
}

/**
 * Fixed-height live thinking preview that replaces blocks in place without scrolling
 * or changing layout height, then reveals each block's lines progressively at a
 * reading-friendly pace.
 */
export function LiveThinkingStream({
  scopeKey,
  text,
  active,
}: {
  scopeKey: string;
  text: string;
  active: boolean;
}) {
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const containerRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(true);
  const [measuredWidth, setMeasuredWidth] = useState<number | undefined>(undefined);
  const [controller] = useState(() =>
    createLiveThinkingController({
      initial: {
        scopeKey,
        text,
        active,
        reducedMotion: prefersReducedMotion,
        paused: false,
      },
    }),
  );
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks offscreen/background visibility and rendered container width for accurate line wrapping
  useEffect(() => {
    const element = containerRef.current;
    let intersecting = true;
    const sync = () => {
      setVisible(intersecting && document.visibilityState === "visible");
    };
    const updateWidth = (widthPx: number) => {
      if (widthPx <= 0) return;
      // 9px per visual unit (~18px per CJK char) leaves natural word-wrap and inline-code slack.
      const next = Math.max(36, Math.min(84, Math.floor(widthPx / 9)));
      setMeasuredWidth((prev) => (prev === next ? prev : next));
    };
    const observer =
      element && typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            const entry = entries.at(-1);
            if (!entry) return;
            intersecting = entry.isIntersecting;
            sync();
          })
        : null;
    const stopResize = element
      ? observeResize(element, (entries) => {
          const width = entries.at(-1)?.contentRect.width;
          if (typeof width === "number") updateWidth(width);
        })
      : null;
    if (element) {
      updateWidth(element.clientWidth);
      if (observer) observer.observe(element);
    }
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      observer?.disconnect();
      stopResize?.();
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes streaming props, container width, and visibility into the external live-thinking timer controller
  useEffect(() => {
    controller.update({
      scopeKey,
      text,
      active,
      reducedMotion: prefersReducedMotion,
      paused: !visible,
      ...(measuredWidth === undefined ? {} : { maxVisualWidth: measuredWidth }),
    });
  }, [controller, scopeKey, text, active, prefersReducedMotion, visible, measuredWidth]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up active reveal/clear timers on unmount
  useEffect(() => () => controller.dispose(), [controller]);

  if (!snapshot) return null;

  return (
    <div
      ref={containerRef}
      data-live-thinking-stream
      className={cn(
        "chat-markdown relative w-full text-sm leading-relaxed text-foreground",
        snapshot.isSettled ? undefined : "min-h-[6.25rem]",
      )}
    >
      <div
        key={snapshot.blockKey}
        style={
          prefersReducedMotion ? undefined : { transitionDuration: `${LIVE_THINKING_CLEAR_MS}ms` }
        }
        className={cn(
          "flex min-w-0 flex-col gap-0.5",
          !prefersReducedMotion && "transition-opacity ease-out",
          snapshot.phase === "clearing" ? "opacity-0" : "opacity-100",
        )}
      >
        {snapshot.showHeading ? (
          <span
            key={`${snapshot.blockKey}:heading`}
            className="live-thinking-line-in block truncate font-bold text-foreground"
          >
            {snapshot.heading}
          </span>
        ) : null}
        {snapshot.visibleLines.map((line) => (
          <span
            key={`${snapshot.blockKey}:${line.id}`}
            className="live-thinking-line-in block break-words text-foreground"
          >
            {renderInlineThoughtMarkdown(line.markdown)}
          </span>
        ))}
      </div>
    </div>
  );
}
