// @effect-diagnostics nodeBuiltinImport:off -- opens unlinked native transcript files with O_NOFOLLOW.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";

import type { OrchestrationV2NativeChildStep } from "@t3tools/contracts";
import type { AcpSubagentTranscriptEntry } from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { antigravityManagedPath } from "./AntigravityProfilePaths.ts";
import {
  ANTIGRAVITY_COMMAND_FIELD_KEYS,
  ANTIGRAVITY_CWD_FIELD_KEYS,
  boundAntigravityToolText,
  sanitizeAntigravityToolPayload,
} from "./AntigravityProtocol.ts";
import type { InvokeRecord } from "./AntigravityStepProto.ts";

export const TRANSCRIPT_BYTE_CAP = 256 * 1024;
export const BATCH_TRANSCRIPT_BYTES = 512 * 1024;
const PENDING_REPLY_TAIL_BYTES = 64 * 1024;
const STEP_TEXT_CAP = 4_000;
const TOOL_INPUT_CAP = 1_000;
const REASONING_TEXT_CAP = 16_000;
const ASSISTANT_TEXT_CAP = 32_000;
const TOOL_OUTPUT_CAP = 8_000;

export const TranscriptLine = Schema.Struct({
  step_index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  source: Schema.optional(Schema.String),
  type: Schema.String,
  status: Schema.optional(Schema.String),
  created_at: Schema.optional(Schema.String),
  thinking: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  tool_calls: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, args: Schema.optional(Schema.Unknown) })),
  ),
});
export type TranscriptStep = Schema.Schema.Type<typeof TranscriptLine>;
const decodeTranscriptLine = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptLine));

// The runtime records each tool argument value as JSON text.
export const decodeArgument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const toolArguments = (args: unknown) =>
  Predicate.isObject(args)
    ? Object.fromEntries(
        Object.entries(args).map(([key, value]) => [
          key,
          typeof value === "string" ? Option.getOrElse(decodeArgument(value), () => value) : value,
        ]),
      )
    : (args ?? {});

const READ_TOOL_NAMES = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
]);
const EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);
const EXECUTE_TOOL_NAMES = new Set(["run_command", "bash", "shell"]);
const FILE_SEARCH_TOOL_NAMES = new Set(["grep_search", "find_by_name", "glob", "ripgrep"]);
const WEB_SEARCH_TOOL_NAMES = new Set(["search_web", "web_search"]);
const WEB_FETCH_TOOL_NAMES = new Set(["read_url_content", "fetch_url"]);

const NON_TOOL_RESULT_STEP_TYPES = new Set([
  "PLANNER_RESPONSE",
  "SYSTEM_MESSAGE",
  "USER_INPUT",
  "CHECKPOINT",
  "ERROR_MESSAGE",
]);

const capText = (value: string, limit: number) =>
  value.length <= limit ? value : `${value.slice(0, limit)}…`;

function parseTranscriptTimestamp(value: string | undefined): DateTime.Utc | undefined {
  return value === undefined ? undefined : Option.getOrUndefined(DateTime.make(value));
}

function stringField(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function rawStringField(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

// Linear scan: transcript content is untrusted and can be hundreds of KiB, so no backtracking regex.
function deliveredSystemMessageBody(content: string): string | undefined {
  const openTag = "<SYSTEM_MESSAGE>";
  for (
    let open = content.indexOf(openTag);
    open !== -1;
    open = content.indexOf(openTag, open + 1)
  ) {
    let start = open + openTag.length;
    let sawNewline = false;
    while (start < content.length && /\s/u.test(content[start]!)) {
      if (content[start] === "\n") sawNewline = true;
      start += 1;
    }
    if (!sawNewline || !content.startsWith("[Message]", start)) continue;
    const close = content.indexOf("</SYSTEM_MESSAGE>", start);
    return content.slice(start, close === -1 ? undefined : close).trim();
  }
  return undefined;
}

/** Extracts the delivered body from an inter-agent `<SYSTEM_MESSAGE>[Message] ... content=...</SYSTEM_MESSAGE>`. */
function extractDeliveredSystemMessage(content: string | undefined): string | undefined {
  if (content === undefined) return undefined;
  const inner =
    deliveredSystemMessageBody(content) ??
    (content.trimStart().startsWith("[Message]") ? content.trim() : undefined);
  if (inner === undefined) return undefined;
  const contentMarker = " content=";
  const contentIndex = inner.indexOf(contentMarker);
  if (contentIndex === -1) return undefined;
  const text = inner.slice(contentIndex + contentMarker.length).trim();
  return text.length > 0 ? text : undefined;
}

/** Strips Antigravity's repeated `Created At:` / `Completed At:` header lines from `GENERIC` outputs. */
function cleanToolResultContent(content: string | undefined): string | undefined {
  if (content === undefined) return undefined;
  const lines = content.split(/\r?\n/u);
  let index = 0;
  while (index < lines.length && /^(?:Created At|Completed At):\s+/u.test(lines[index] ?? "")) {
    index += 1;
  }
  const cleaned = lines.slice(index).join("\n").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function transcriptStepToolStatus(
  resultStep: TranscriptStep | undefined,
  finalize: boolean,
): {
  readonly status: NonNullable<AcpToolCallState["status"]>;
  readonly projectedStatus?: "interrupted" | undefined;
} {
  if (resultStep === undefined) {
    return finalize
      ? { status: "failed", projectedStatus: "interrupted" }
      : { status: "inProgress" };
  }
  const normalized = resultStep.status?.trim().toUpperCase();
  if (
    normalized === "ERROR" ||
    normalized === "FAILED" ||
    normalized === "CANCELED" ||
    normalized === "CANCELLED"
  ) {
    return { status: "failed" };
  }
  if (normalized === "RUNNING" || normalized === "PENDING" || normalized === "IN_PROGRESS") {
    return finalize
      ? { status: "failed", projectedStatus: "interrupted" }
      : { status: "inProgress" };
  }
  return { status: "completed" };
}

function transcriptToolCallToAcpState(input: {
  readonly toolCallId: string;
  readonly call: NonNullable<TranscriptStep["tool_calls"]>[number];
  readonly resultStep: TranscriptStep | undefined;
  readonly finalize: boolean;
}): {
  readonly toolCall: AcpToolCallState;
  readonly projectedStatus?: "interrupted" | undefined;
} {
  const decodedArgs = toolArguments(input.call.args);
  const rawInput = Predicate.isObject(decodedArgs)
    ? (decodedArgs as Record<string, unknown>)
    : undefined;
  const { status, projectedStatus } = transcriptStepToolStatus(input.resultStep, input.finalize);
  const errorText = input.resultStep?.error?.trim();
  const contentText = cleanToolResultContent(input.resultStep?.content);
  const outputText =
    status === "failed" ? errorText || contentText : (contentText ?? (errorText || undefined));
  const boundedOutput =
    outputText === undefined ? undefined : boundAntigravityToolText(outputText, TOOL_OUTPUT_CAP);
  const sanitizedInput = sanitizeAntigravityToolPayload(rawInput ?? decodedArgs);
  const sanitizedInputRecord = Predicate.isObject(sanitizedInput)
    ? (sanitizedInput as Record<string, unknown>)
    : undefined;
  const toolSummary = stringField(rawInput, ["toolSummary"]);
  const name = input.call.name.trim();
  const lower = name.toLowerCase();

  if (READ_TOOL_NAMES.has(lower)) {
    const targetPath = stringField(rawInput, [
      "Path",
      "AbsolutePath",
      "File",
      "DirectoryPath",
      "path",
      "file_path",
      "filePath",
    ]);
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "read",
        status,
        ...(targetPath === undefined ? { title: toolSummary ?? name } : {}),
        data: {
          ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(targetPath === undefined ? {} : { locations: [{ path: targetPath }] }),
        },
      },
    };
  }

  if (EDIT_TOOL_NAMES.has(lower)) {
    const targetPath = stringField(rawInput, [
      "Path",
      "TargetFile",
      "AbsolutePath",
      "path",
      "file_path",
      "filePath",
    ]);
    const oldText = rawStringField(rawInput, ["Target", "TargetContent", "old_str", "oldText"]);
    const newText = rawStringField(rawInput, [
      "Replacement",
      "ReplacementContent",
      "Content",
      "CodeContent",
      "new_str",
      "newText",
    ]);
    const diffContent =
      targetPath !== undefined && newText !== undefined
        ? [
            {
              type: "diff",
              path: targetPath,
              ...(oldText === undefined
                ? {}
                : { oldText: boundAntigravityToolText(oldText, TOOL_OUTPUT_CAP) }),
              newText: boundAntigravityToolText(newText, TOOL_OUTPUT_CAP),
            },
          ]
        : undefined;
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "edit",
        status,
        ...(targetPath === undefined ? { title: toolSummary ?? name } : {}),
        data: {
          ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(targetPath === undefined ? {} : { locations: [{ path: targetPath }] }),
          ...(diffContent === undefined ? {} : { content: diffContent }),
        },
      },
    };
  }

  if (EXECUTE_TOOL_NAMES.has(lower)) {
    const command = stringField(rawInput, ANTIGRAVITY_COMMAND_FIELD_KEYS);
    const cwd = stringField(rawInput, ANTIGRAVITY_CWD_FIELD_KEYS);
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "execute",
        status,
        title: toolSummary ?? command ?? name,
        ...(command === undefined ? {} : { command }),
        data: {
          ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(command === undefined ? {} : { command }),
          ...(cwd === undefined ? {} : { cwd }),
        },
      },
    };
  }

  if (FILE_SEARCH_TOOL_NAMES.has(lower)) {
    const query = stringField(rawInput, ["Query", "Pattern", "query", "pattern"]);
    const searchPath = stringField(rawInput, [
      "SearchPath",
      "SearchDirectory",
      "DirectoryPath",
      "path",
      "Path",
    ]);
    const normalizedInput = {
      ...sanitizedInputRecord,
      ...(query === undefined ? {} : { query, pattern: query }),
      ...(searchPath === undefined ? {} : { path: searchPath }),
    };
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "search",
        status,
        ...(toolSummary === undefined ? {} : { title: toolSummary }),
        data: {
          rawInput: normalizedInput,
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(searchPath === undefined ? {} : { locations: [{ path: searchPath }] }),
        },
      },
    };
  }

  if (WEB_SEARCH_TOOL_NAMES.has(lower)) {
    const query = stringField(rawInput, ["query", "Query", "search_query", "q"]);
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "search",
        status,
        title: "Web search",
        data: {
          title: "Web search",
          rawInput: {
            ...sanitizedInputRecord,
            ...(query === undefined ? {} : { query }),
          },
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
        },
      },
    };
  }

  if (WEB_FETCH_TOOL_NAMES.has(lower)) {
    const url = stringField(rawInput, ["Url", "url", "URL"]);
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "fetch",
        status,
        title: toolSummary ?? name,
        data: {
          ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(url === undefined ? {} : { locations: [{ path: url }] }),
        },
      },
    };
  }

  const title = name.startsWith("mcp_") ? `Run ${name}` : (toolSummary ?? name);
  return {
    projectedStatus,
    toolCall: {
      toolCallId: input.toolCallId,
      kind: "other",
      status,
      title,
      data: {
        ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
        ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
      },
    },
  };
}

/**
 * Projects an Antigravity child conversation's `transcript.jsonl` into standard ACP subagent
 * timeline entries (thinking, typed tool calls paired with their results, follow-up user messages,
 * assistant messages, and errors).
 */
export function transcriptToSubagentEntries(
  contents: string,
  options: {
    readonly prompt: string;
    readonly childPrefix?: string | undefined;
    readonly childLabel?: string | undefined;
    readonly finalize?: boolean | undefined;
  },
): ReadonlyArray<AcpSubagentTranscriptEntry> {
  const steps = contents.split("\n").flatMap((line) => {
    const decoded = decodeTranscriptLine(line);
    return Option.isSome(decoded) ? [decoded.value] : [];
  });
  const prefix = options.childPrefix ?? "";
  const label = options.childLabel?.trim() || undefined;
  const finalize = options.finalize === true;
  const launchPrompt = options.prompt.trim();
  const entries: Array<AcpSubagentTranscriptEntry> = [];

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    const createdAt = parseTranscriptTimestamp(step.created_at);

    if (step.type === "CHECKPOINT") continue;

    if (step.type === "SYSTEM_MESSAGE") {
      if (
        step.step_index === 0 &&
        (launchPrompt === "" || step.content?.includes(launchPrompt) === true)
      ) {
        continue;
      }
      const delivered = extractDeliveredSystemMessage(step.content);
      if (delivered !== undefined) {
        entries.push({
          kind: "user_message",
          itemId: `${prefix}step:${step.step_index}:user`,
          text: capText(delivered, ASSISTANT_TEXT_CAP),
          createdAt,
        });
      }
      continue;
    }

    if (step.type === "USER_INPUT") {
      const text = step.content?.trim();
      if (text) {
        entries.push({
          kind: "user_message",
          itemId: `${prefix}step:${step.step_index}:user`,
          text: capText(text, ASSISTANT_TEXT_CAP),
          createdAt,
        });
      }
      continue;
    }

    if (step.type === "ERROR_MESSAGE") {
      const message = (step.error ?? step.content ?? "").trim();
      if (message) {
        entries.push({
          kind: "error",
          itemId: `${prefix}step:${step.step_index}:error`,
          message: capText(message, STEP_TEXT_CAP),
          createdAt,
        });
      }
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      const thinking = step.thinking?.trim();
      if (thinking) {
        const stepStatus = step.status?.trim().toUpperCase();
        const running =
          !finalize &&
          (stepStatus === "RUNNING" || stepStatus === "PENDING" || stepStatus === "IN_PROGRESS");
        entries.push({
          kind: "reasoning",
          itemId: `${prefix}step:${step.step_index}:thinking`,
          title: label ? `${label} · Thinking` : "Thinking",
          text: capText(thinking, REASONING_TEXT_CAP),
          status: running ? "running" : "completed",
          createdAt,
        });
      }

      const content = step.content?.trim();
      if (content) {
        const capped = capText(content, ASSISTANT_TEXT_CAP);
        entries.push({
          kind: "assistant_message",
          itemId: `${prefix}step:${step.step_index}:assistant`,
          text: label ? `**${label}**\n\n${capped}` : capped,
          createdAt,
        });
      }

      const calls = step.tool_calls ?? [];
      if (calls.length > 0) {
        // Pair each tool call 1-to-1 with the following tool-result steps until the next turn boundary.
        const resultSteps: Array<TranscriptStep> = [];
        let cursor = index + 1;
        while (cursor < steps.length && resultSteps.length < calls.length) {
          const candidate = steps[cursor]!;
          if (candidate.type === "CHECKPOINT") {
            cursor += 1;
            continue;
          }
          if (NON_TOOL_RESULT_STEP_TYPES.has(candidate.type)) break;
          resultSteps.push(candidate);
          cursor += 1;
        }
        index = cursor - 1;

        for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
          const call = calls[callIndex]!;
          const resultStep = resultSteps[callIndex];
          const itemId = `${prefix}step:${step.step_index}:tool:${callIndex}`;
          const { toolCall, projectedStatus } = transcriptToolCallToAcpState({
            toolCallId: itemId,
            call,
            resultStep,
            finalize,
          });
          entries.push({
            kind: "tool",
            itemId,
            toolCall,
            ...(projectedStatus === undefined ? {} : { projectedStatus }),
            createdAt: parseTranscriptTimestamp(resultStep?.created_at) ?? createdAt,
          });
        }
      }
      continue;
    }

    // Any standalone error step outside a planner response still surfaces visibly.
    if (step.status?.trim().toUpperCase() === "ERROR") {
      const message = (step.error ?? cleanToolResultContent(step.content) ?? "").trim();
      if (message) {
        entries.push({
          kind: "error",
          itemId: `${prefix}step:${step.step_index}:error`,
          message: capText(message, STEP_TEXT_CAP),
          createdAt,
        });
      }
    }
  }

  return entries;
}

/** Skips the runtime's opening envelope around the launch prompt the view already shows. */
function transcriptSteps(
  contents: string,
  prompt: string,
): ReadonlyArray<OrchestrationV2NativeChildStep> {
  const launchPrompt = prompt.trim();
  return contents.split("\n").flatMap((line) =>
    Option.match(decodeTranscriptLine(line), {
      onNone: () => [],
      onSome: (step) =>
        step.step_index === 0 &&
        step.type === "SYSTEM_MESSAGE" &&
        launchPrompt !== "" &&
        step.content?.includes(launchPrompt) === true
          ? []
          : [
              {
                index: step.step_index,
                type: step.type,
                status: step.status ?? null,
                text:
                  step.content !== undefined || step.error !== undefined
                    ? capText(step.content ?? step.error ?? "", STEP_TEXT_CAP)
                    : null,
                toolCalls: (step.tool_calls ?? []).map((call) => ({
                  name: call.name,
                  input: capText(JSON.stringify(toolArguments(call.args)), TOOL_INPUT_CAP),
                })),
              },
            ],
    }),
  );
}

/** agy names the model a session ran only on its `PLANNER_RESPONSE` transcript steps. */
export function latestPlannerModel(
  contents: string,
  options?: { readonly stopAtUserInput?: boolean },
): string | undefined {
  const lines = contents.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const step = Option.getOrUndefined(decodeTranscriptLine(lines[index]!));
    if (step === undefined) continue;
    if (options?.stopAtUserInput === true && step.type === "USER_INPUT") return undefined;
    const model = step.type === "PLANNER_RESPONSE" ? step.model?.trim() : undefined;
    if (model) return model;
  }
  return undefined;
}

async function resolveManagedTranscriptPath(
  profileRoot: string,
  conversationId: string,
  logUri?: string | undefined,
): Promise<string | undefined> {
  const expected = (
    await antigravityManagedPath(
      profileRoot,
      ["antigravity-acp", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"],
      "file",
    )
  )?.path;
  if (expected === undefined) return undefined;
  if (logUri !== undefined) {
    let named: string;
    try {
      named = NodeURL.fileURLToPath(logUri);
    } catch {
      return undefined;
    }
    if ((await NodeFSP.realpath(named).catch(() => undefined)) !== expected) return undefined;
  }
  return expected;
}

/**
 * Opens an unlinked `transcript.jsonl` tail and aligns to a clean line boundary when truncated.
 */
export async function readTranscriptTail(input: {
  readonly profileRoot: string;
  readonly conversationId: string;
  readonly byteCap: number;
  readonly logUri?: string | undefined;
}): Promise<{ readonly contents: string; readonly truncated: boolean } | undefined> {
  const expected = await resolveManagedTranscriptPath(
    input.profileRoot,
    input.conversationId,
    input.logUri,
  );
  if (expected === undefined) return undefined;
  const handle = await NodeFSP.open(
    expected,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    const tailStart = Math.max(0, stat.size - input.byteCap);
    // One extra byte tells whether the retained tail starts on a line boundary.
    const readStart = Math.max(0, tailStart - 1);
    const buffer = Buffer.alloc(stat.size - readStart);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readStart);
    const bytes = buffer.subarray(0, bytesRead);
    let lineStart = 0;
    if (tailStart > 0) {
      const newline = bytes.indexOf(0x0a);
      if (newline === -1) return { contents: "", truncated: true };
      lineStart = newline + 1;
    }
    const contents = bytes.toString("utf8", lineStart);
    return { contents, truncated: tailStart > 0 };
  } finally {
    await handle.close();
  }
}

export async function readChildTranscriptRaw(
  profileRoot: string,
  child: InvokeRecord["children"][number],
  byteCap: number,
) {
  return readTranscriptTail({
    profileRoot,
    conversationId: child.conversationId,
    byteCap,
    logUri: child.logUri,
  });
}

export async function readChildTranscript(
  profileRoot: string,
  child: InvokeRecord["children"][number],
  prompt: string,
  byteCap: number,
) {
  const raw = await readChildTranscriptRaw(profileRoot, child, byteCap);
  if (raw === undefined) return undefined;
  return {
    steps: raw.contents.length === 0 ? [] : transcriptSteps(raw.contents, prompt),
    truncated: raw.truncated,
  };
}

export async function readLastTranscriptLine(
  profileRoot: string,
  sessionId: string,
): Promise<TranscriptStep | undefined> {
  for (const byteCap of [PENDING_REPLY_TAIL_BYTES, TRANSCRIPT_BYTE_CAP]) {
    const raw = await readTranscriptTail({
      profileRoot,
      conversationId: sessionId,
      byteCap,
    });
    if (raw === undefined) return undefined;
    const trimmed = raw.contents.trimEnd();
    if (trimmed.length === 0) {
      if (!raw.truncated) return undefined;
      continue;
    }
    const lastNewline = trimmed.lastIndexOf("\n");
    const line = lastNewline === -1 ? trimmed : trimmed.slice(lastNewline + 1);
    return Option.getOrUndefined(decodeTranscriptLine(line));
  }
  return undefined;
}
