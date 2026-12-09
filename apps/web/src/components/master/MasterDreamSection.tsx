import type { ThreadId } from "@t3tools/contracts";
import { T, useMessages } from "gt-react";
import { MoonIcon } from "lucide-react";

import { useClientSettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import type { MasterDreamSessionItem } from "./masterDreamSessions";

export function MasterDreamSection(props: {
  readonly sessions: ReadonlyArray<MasterDreamSessionItem>;
  readonly onOpenSession: (dreamThreadId: ThreadId) => void;
}) {
  const messages = useMessages();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);

  return (
    <div className="space-y-4">
      {props.sessions.length > 0 ? (
        <div className="divide-y divide-border/60 rounded-xl border border-border/65">
          {props.sessions.map((session) => (
            <button
              key={session.threadId}
              type="button"
              onClick={() => props.onOpenSession(session.threadId)}
              className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-muted/45"
            >
              <MoonIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                {session.title}
              </span>
              {session.running ? (
                <span className="size-1.5 shrink-0 rounded-full bg-primary" />
              ) : (
                <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                  {formatDayAwareTimestamp(
                    session.updatedAt,
                    timestampFormat,
                    undefined,
                    undefined,
                    messages,
                  )}
                </span>
              )}
            </button>
          ))}
        </div>
      ) : (
        <div className="py-10 text-center text-sm text-muted-foreground">
          <T>No Dream sessions recorded yet.</T>
        </div>
      )}
    </div>
  );
}
