// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite reads the native session database read-only.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import type {
  OrchestrationV2NativeChildStep,
  OrchestrationV2NativeChildWork,
} from "@t3tools/contracts/orchestrationV2";
import type {
  AcpBackgroundCommandActivity,
  AcpBackgroundCommandTaskProgress,
  AcpPromptBackgroundActivity,
  AcpSubagentTranscriptEntry,
  AcpTerminatedBackgroundCommandTask,
} from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";
import { protoFields } from "./AntigravityConfig.ts";
export { protoFields };
import {
  boundAntigravityToolText,
  isCutAntigravityToolText,
  sanitizeAntigravityToolPayload,
} from "./AntigravityProtocol.ts";

// Field numbers from the runtime's trajectory protos (exa.cortex_pb).
const STEP_METADATA = 5;
const METADATA_TOOL_CALL = 4;
const STEP_PLANNER_RESPONSE = 20;
const PLANNER_REPLY_TEXT = 1;
const PLANNER_TOOL_CALLS = 7;
const STEP_INVOKE_SUBAGENT = 143;
const INVOKE_SPECS = 9;
const INVOKE_RESULTS = 10;
const INVOKE_SUBAGENT_STEP_TYPE = 127;

// One open reads at most this much; past any bound the batch view stays as it was.
const MAX_STEP_BYTES = 1024 * 1024;
const MAX_INVOKE_ROWS = 200;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_CHILDREN = 16;
const TRANSCRIPT_BYTE_CAP = 256 * 1024;
const BATCH_TRANSCRIPT_BYTES = 512 * 1024;
const STEP_TEXT_CAP = 4_000;
const TOOL_INPUT_CAP = 1_000;
const MAX_MESSAGE_FILES = 8_192;
const MAX_INBOX_DIRECTORY_FILES = 16_384;
const MAX_DETACHED_CHILDREN = 1_024;
const INBOX_READ_CONCURRENCY = 32;

/** T3's title for a batch whose launch text it never saw. */
export const ANTIGRAVITY_SUBAGENT_BATCH_TITLE = "Antigravity subagent batch";

interface AntigravityChildLaunch {
  readonly role: string;
  readonly prompt: string;
}

const LaunchInput = Schema.Struct({ Role: Schema.String, Prompt: Schema.String });
const SwarmAddInput = Schema.Struct({
  action: Schema.String,
  name: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  brief: Schema.optional(Schema.String),
  n: Schema.optional(Schema.Number),
  tasks: Schema.optional(Schema.Array(Schema.String)),
});
// agy 1.5 launches one child per call with a flat input; earlier releases send a batch.
const decodeLaunchInput = Schema.decodeUnknownOption(
  Schema.Union([Schema.Struct({ Subagents: Schema.NonEmptyArray(LaunchInput) }), LaunchInput]),
);
const decodeSwarmAddInput = Schema.decodeUnknownOption(SwarmAddInput);

// The tool input is untrusted; a huge `n` must not allocate a launch per requested worker.
const MAX_SWARM_ADD_LAUNCHES = 64;

function swarmAddLaunches(input: unknown): ReadonlyArray<AntigravityChildLaunch> | undefined {
  const decoded = Option.getOrUndefined(decodeSwarmAddInput(input));
  if (decoded === undefined || decoded.action.trim().toLowerCase() !== "add") return undefined;
  const baseName = decoded.name?.trim().replace(/^@/, "") ?? "";
  const brief = decoded.brief?.trim() ?? "";
  const tasks = decoded.tasks ?? [];
  const requestedCount =
    decoded.n !== undefined && Number.isFinite(decoded.n) ? Math.trunc(decoded.n) : 0;
  const count = Math.min(Math.max(tasks.length, requestedCount, 1), MAX_SWARM_ADD_LAUNCHES);
  const roleSuffix =
    decoded.role !== undefined && decoded.role.trim().length > 0 && decoded.role !== "worker"
      ? ` (${decoded.role.trim()})`
      : "";

  if (count === 1) {
    const task = tasks[0]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : brief || task;
    return [
      {
        role: baseName.length > 0 ? `@${baseName}${roleSuffix}` : `Swarm worker${roleSuffix}`,
        prompt,
      },
    ];
  }

  return Array.from({ length: count }, (_, index) => {
    const task = tasks[index]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : task || brief;
    const role =
      baseName.length > 0
        ? `@${baseName}-${index + 1}${roleSuffix}`
        : `Swarm worker ${index + 1}${roleSuffix}`;
    return { role, prompt };
  });
}

/** `invoke_subagent` or native `swarm` (`action: "add"`) arguments. */
export function antigravitySubagentLaunches(
  input: unknown,
): ReadonlyArray<AntigravityChildLaunch> | undefined {
  const classic = Option.getOrUndefined(
    Option.map(decodeLaunchInput(input), (decoded) =>
      ("Subagents" in decoded ? decoded.Subagents : [decoded]).map((entry) => ({
        role: entry.Role,
        prompt: entry.Prompt,
      })),
    ),
  );
  return classic ?? swarmAddLaunches(input);
}

/** Batch title and prompt; reads match permission-prompt tool call ids against this exact text. */
export function describeAntigravitySubagentLaunches(
  launches: ReadonlyArray<AntigravityChildLaunch>,
) {
  const [only] = launches;
  return launches.length === 1 && only !== undefined
    ? { title: only.role, prompt: only.prompt }
    : {
        title: launches.map((launch) => launch.role).join(", "),
        prompt: launches.map((launch) => `${launch.role}\n${launch.prompt}`).join("\n\n"),
      };
}

// Keep a leading byte order mark: T3 stores launch text with it.
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const messages = (bytes: Uint8Array, field: number) =>
  protoFields(bytes).flatMap(([number, value]) => (number === field ? [value] : []));
const message = (bytes: Uint8Array | undefined, field: number) =>
  bytes === undefined ? undefined : messages(bytes, field)[0];
const text = (bytes: Uint8Array | undefined, field: number) => {
  const value = message(bytes, field);
  return value === undefined ? undefined : textDecoder.decode(value);
};

interface InvokeRecord {
  readonly toolCallId: string | undefined;
  readonly launches: ReadonlyArray<AntigravityChildLaunch>;
  readonly children: ReadonlyArray<{
    readonly conversationId: string;
    readonly logUri?: string | undefined;
  }>;
}

const NATIVE_ID = /^[A-Za-z0-9-]{1,64}$/;

/** Undefined for steps this reader cannot decode, so they never count as proof. */
const safely =
  <A>(decode: (payload: Uint8Array) => A) =>
  (payload: Uint8Array): A | undefined => {
    try {
      return decode(payload);
    } catch {
      return undefined;
    }
  };

const decodeInvokeRecord = safely((payload): InvokeRecord | undefined => {
  const invoke = message(payload, STEP_INVOKE_SUBAGENT);
  if (invoke === undefined) return undefined;
  const children = messages(invoke, INVOKE_RESULTS).map((result) => ({
    conversationId: text(result, 1) ?? "",
    logUri: text(result, 2) ?? "",
  }));
  if (!children.every((child) => NATIVE_ID.test(child.conversationId))) return undefined;
  return {
    toolCallId: text(message(message(payload, STEP_METADATA), METADATA_TOOL_CALL), 1),
    launches: messages(invoke, INVOKE_SPECS).map((spec) => ({
      role: text(spec, 2) ?? "",
      prompt: text(spec, 3) ?? "",
    })),
    children,
  };
});

/** What a protobuf `PLANNER_RESPONSE` step payload answered; `undefined` if unreadable. */
export const antigravityPlannerStepReply = safely((payload) => {
  const planner = message(payload, STEP_PLANNER_RESPONSE);
  if (planner === undefined) return undefined;
  return {
    hasToolCalls: messages(planner, PLANNER_TOOL_CALLS).length > 0,
    // Every turn end reads this; bytes stop at the first word instead of decoding a long reply.
    blank:
      message(planner, PLANNER_REPLY_TEXT)?.every(
        (byte) => byte === 0x20 || (byte >= 0x09 && byte <= 0x0d),
      ) === true,
  };
});

const plannerInvokeCallIds = safely((payload): ReadonlyArray<string> => {
  const planner = message(payload, STEP_PLANNER_RESPONSE);
  if (planner === undefined) return [];
  return messages(planner, PLANNER_TOOL_CALLS).flatMap((call) => {
    const id = text(call, 1);
    return text(call, 2) === "invoke_subagent" && id !== undefined ? [id] : [];
  });
});

const payloadOf = (row: unknown) =>
  row !== null &&
  typeof row === "object" &&
  "step_payload" in row &&
  row.step_payload instanceof Uint8Array
    ? row.step_payload
    : undefined;

interface BatchLaunch {
  readonly title: string | null;
  readonly prompt: string;
}

const plannerCallIdsAt = (database: NodeSqlite.DatabaseSync, plannerIdx: number) => {
  const planner = payloadOf(
    database
      .prepare(
        "SELECT step_payload FROM steps WHERE idx = ? AND step_format = 0 AND length(step_payload) <= ?",
      )
      .get(plannerIdx, MAX_STEP_BYTES),
  );
  return planner === undefined ? undefined : plannerInvokeCallIds(planner);
};

/**
 * Auto-approved calls carry `<sessionId>:<plannerStep>`; the record with that planner call's id
 * is the proof. Permission prompts carry a random id, so the launch text must match one record
 * no auto-approved sibling claims, and no sibling may share the text.
 */
function findInvokeRecord(
  database: NodeSqlite.DatabaseSync,
  input: {
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
  },
): InvokeRecord | undefined {
  const plannerIdxOf = (nativeTaskId: string) => {
    const stepId = /^(.+):(\d+)$/.exec(nativeTaskId);
    return stepId === null ? undefined : stepId[1] === input.rootSessionId ? Number(stepId[2]) : -1;
  };
  const plannerIdx = plannerIdxOf(input.nativeTaskId);
  if (plannerIdx !== undefined) {
    if (plannerIdx < 0) return undefined;
    const callIds = plannerCallIdsAt(database, plannerIdx) ?? [];
    const [callId] = callIds;
    if (callIds.length !== 1) return undefined;
    // The record follows the planner step that issued the call.
    let rows = 0;
    let bytes = 0;
    for (const row of database
      .prepare(
        // SQLite returns only in-bound payloads, so an oversized row never reaches this process.
        "SELECT length(step_payload) AS size, CASE WHEN length(step_payload) <= ? THEN step_payload END AS step_payload FROM steps WHERE step_type = ? AND step_format = 0 AND idx > ? ORDER BY idx",
      )
      .iterate(MAX_STEP_BYTES, INVOKE_SUBAGENT_STEP_TYPE, plannerIdx)) {
      const size = row !== null && typeof row === "object" && "size" in row ? Number(row.size) : 0;
      rows += 1;
      bytes += size;
      if (rows > MAX_INVOKE_ROWS || size > MAX_STEP_BYTES || bytes > MAX_SCAN_BYTES)
        return undefined;
      const payload = payloadOf(row);
      const record = payload === undefined ? undefined : decodeInvokeRecord(payload);
      if (record !== undefined && record.toolCallId === callId) return complete(record);
    }
    return undefined;
  }
  const totals = database
    .prepare(
      "SELECT count(*) AS rows, coalesce(sum(length(step_payload)), 0) AS bytes, coalesce(max(length(step_payload)), 0) AS largest, sum(step_format != 0) AS other FROM steps WHERE step_type = ?",
    )
    .get(INVOKE_SUBAGENT_STEP_TYPE);
  const total = (key: string) =>
    totals !== undefined && key in totals ? Number(totals[key as keyof typeof totals] ?? 0) : 0;
  const sameText = (launch: BatchLaunch) =>
    launch.title === input.launch.title && launch.prompt === input.launch.prompt;
  if (
    input.siblings.some(sameText) ||
    total("rows") > MAX_INVOKE_ROWS ||
    total("bytes") > MAX_SCAN_BYTES ||
    total("largest") > MAX_STEP_BYTES ||
    total("other") > 0
  ) {
    return undefined;
  }
  const claimed = new Set<string>();
  for (const sibling of input.siblings) {
    const idx = plannerIdxOf(sibling.nativeTaskId);
    // A sibling whose launch text is missing, or cut under the same roles, or whose planner step
    // is unreadable, cannot be ruled out.
    if (idx === undefined) {
      if (
        sibling.title === ANTIGRAVITY_SUBAGENT_BATCH_TITLE ||
        (sibling.title !== null && isCutAntigravityToolText(sibling.title)) ||
        (isCutAntigravityToolText(sibling.prompt) &&
          (sibling.title === null || sibling.title === input.launch.title))
      )
        return undefined;
      continue;
    }
    if (idx < 0) continue;
    const callIds = plannerCallIdsAt(database, idx);
    if (callIds === undefined || callIds.length === 0) return undefined;
    for (const callId of callIds) claimed.add(callId);
  }
  const matches: Array<InvokeRecord> = [];
  for (const row of database
    .prepare("SELECT step_payload FROM steps WHERE step_type = ? ORDER BY idx")
    .iterate(INVOKE_SUBAGENT_STEP_TYPE)) {
    const payload = payloadOf(row);
    const record = payload === undefined ? undefined : decodeInvokeRecord(payload);
    // An unreadable record could be an identical launch, so uniqueness is unproven.
    if (record === undefined) return undefined;
    if (record.toolCallId !== undefined && claimed.has(record.toolCallId)) continue;
    // T3 stored the launch from the bounded tool payload, so bound the record the same way.
    const described = describeAntigravitySubagentLaunches(
      record.launches.map((launch) => ({
        role: boundAntigravityToolText(launch.role),
        prompt: boundAntigravityToolText(launch.prompt),
      })),
    );
    if (sameText(described)) {
      matches.push(record);
    }
  }
  const [match] = matches;
  return matches.length === 1 && match !== undefined ? complete(match) : undefined;
}

const complete = (record: InvokeRecord) =>
  record.launches.length === record.children.length && record.children.length <= MAX_CHILDREN
    ? record
    : undefined;

const TranscriptLine = Schema.Struct({
  step_index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  source: Schema.optional(Schema.String),
  type: Schema.String,
  status: Schema.optional(Schema.String),
  created_at: Schema.optional(Schema.String),
  thinking: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  truncated_fields: Schema.optional(Schema.Array(Schema.String)),
  tool_calls: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, args: Schema.optional(Schema.Unknown) })),
  ),
});
type TranscriptStep = typeof TranscriptLine.Type;
const decodeTranscriptLine = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptLine));

const REASONING_TEXT_CAP = 16_000;
const ASSISTANT_TEXT_CAP = 32_000;
const TOOL_OUTPUT_CAP = 8_000;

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
    const command = stringField(rawInput, [
      "CommandLine",
      "command_line",
      "commandLine",
      "command",
    ]);
    const cwd = stringField(rawInput, [
      "Cwd",
      "WorkingDirectory",
      "working_dir",
      "workingDir",
      "cwd",
    ]);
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

const COMPACT_TRUNCATION_MARKER = /(?:^|\r?\n)<truncated \d+ (?:bytes|lines)>(?:\r?\n|$)/u;
const SWARM_ASSIGNMENT_HEADER =
  /^You have just started\. Your assignment \(recorded on the board as #[^)]+\):\s*/u;
const ASSIGNED_SLICE_PREFIX = /^Assigned slice:\s*/u;
const TOOL_TEXT_TRUNCATED_PREFIX = "[Earlier output truncated]\n\n";
const TRUNCATION_MARKER = /<truncated \d+ bytes>/;
const CUT_PROBE_LENGTH = 64;
// A byte cut can split a multibyte character, so the probes stay clear of the cut edge.
const CUT_EDGE_SLACK = 4;

/**
 * Whether a step whose long content the runtime cut in the middle is the envelope around
 * `launchPrompt`: the text on both sides of the cut marker must come from the prompt.
 */
function isCutLaunchEnvelope(step: TranscriptStep, launchPrompt: string): boolean {
  const content = step.content;
  if (content === undefined || step.truncated_fields?.includes("content") !== true) return false;
  const marker = TRUNCATION_MARKER.exec(content);
  if (marker === null) return false;
  const head = content.slice(0, marker.index).trimEnd().slice(0, -CUT_EDGE_SLACK);
  const tail = content
    .slice(marker.index + marker[0].length)
    .trimStart()
    .slice(CUT_EDGE_SLACK);
  const headProbe = head.slice(-CUT_PROBE_LENGTH);
  const tailProbe = tail.slice(0, CUT_PROBE_LENGTH);
  return (
    headProbe.length === CUT_PROBE_LENGTH &&
    tailProbe.length === CUT_PROBE_LENGTH &&
    launchPrompt.includes(headProbe) &&
    launchPrompt.includes(tailProbe)
  );
}

function parseTranscriptSteps(contents: string): ReadonlyArray<TranscriptStep> {
  return contents.split("\n").flatMap((line) => {
    const decoded = decodeTranscriptLine(line);
    return Option.isSome(decoded) ? [decoded.value] : [];
  });
}

function splitParagraphs(text: string): ReadonlyArray<string> {
  return text
    .split(/\r?\n\r?\n/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function allParagraphsIn(chunk: string, haystack: string): boolean {
  const parts = splitParagraphs(chunk);
  return parts.length > 0 && parts.every((part) => haystack.includes(part));
}

function unwrapOpeningSystemMessage(content: string): string {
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
    const contentMarker = " content=";
    const contentIndex = content.indexOf(contentMarker, start);
    if (contentIndex === -1) break;
    const bodyStart = contentIndex + contentMarker.length;
    const close = content.lastIndexOf("</SYSTEM_MESSAGE>");
    return content.slice(bodyStart, close > bodyStart ? close : undefined).trim();
  }
  const trimmed = content.trim();
  if (trimmed.startsWith("[Message]")) {
    const contentMarker = " content=";
    const contentIndex = trimmed.indexOf(contentMarker);
    if (contentIndex !== -1) return trimmed.slice(contentIndex + contentMarker.length).trim();
  }
  if (trimmed.startsWith("<USER_REQUEST")) {
    const openEnd = trimmed.indexOf(">");
    if (openEnd !== -1) {
      const closeStart = trimmed.lastIndexOf("</USER_REQUEST>");
      return trimmed.slice(openEnd + 1, closeStart > openEnd ? closeStart : undefined).trim();
    }
  }
  return trimmed;
}

function stripSwarmOpeningPrefix(text: string): {
  readonly text: string;
  readonly hasAssignedSlice: boolean;
} {
  const withoutIntro = text.replace(SWARM_ASSIGNMENT_HEADER, "").trimStart();
  const hasAssignedSlice = ASSIGNED_SLICE_PREFIX.test(withoutIntro);
  const body = hasAssignedSlice
    ? withoutIntro.replace(ASSIGNED_SLICE_PREFIX, "").trimStart()
    : withoutIntro;
  return { text: body.trim(), hasAssignedSlice };
}

function headMatchesCappedPrompt(
  head: string,
  hasAssignedSlice: boolean,
  cappedHead: string,
  headIsTruncated: boolean,
): boolean {
  const matches = (candidate: string) =>
    candidate.startsWith(cappedHead) || (headIsTruncated && cappedHead.startsWith(candidate));
  if (matches(head)) return true;
  if (!hasAssignedSlice) return false;
  // Swarm runtime orders `Assigned slice: <task>` before `<brief>`, whereas launchPrompt starts with `<brief>`.
  for (const match of head.matchAll(/\r?\n\r?\n/gu)) {
    const suffix = head.slice(match.index + match[0].length).trimStart();
    if (suffix.length > 0 && matches(suffix)) return true;
  }
  return headIsTruncated ? allParagraphsIn(head, cappedHead) : allParagraphsIn(cappedHead, head);
}

/**
 * Matches an opening `SYSTEM_MESSAGE` against the launch prompt, accounting for compact
 * `transcript.jsonl` middle truncation (`\n<truncated N bytes|lines>\n`), tail-capped `…` prompts,
 * and `boundAntigravityToolText` head-cut prompts.
 */
function matchesLaunchPrompt(step: TranscriptStep, launchPrompt: string): boolean {
  const content = step.content ?? "";
  if (content === "") return false;
  if (allParagraphsIn(launchPrompt, content) || isCutLaunchEnvelope(step, launchPrompt)) {
    return true;
  }

  const body = unwrapOpeningSystemMessage(content);
  const cappedHead = launchPrompt.endsWith("…")
    ? launchPrompt
        .slice(0, -1)
        .replace(/[\uD800-\uDBFF]$/u, "")
        .trimEnd()
    : undefined;
  const cutTail = launchPrompt.startsWith(TOOL_TEXT_TRUNCATED_PREFIX)
    ? launchPrompt
        .slice(TOOL_TEXT_TRUNCATED_PREFIX.length)
        .replace(/^[\uDC00-\uDFFF]/u, "")
        .trimStart()
    : undefined;

  const truncatedParts = body.split(COMPACT_TRUNCATION_MARKER);
  if (truncatedParts.length === 1) {
    const { text: strippedBody, hasAssignedSlice } = stripSwarmOpeningPrefix(body);
    if (
      cappedHead !== undefined &&
      cappedHead.length > 0 &&
      headMatchesCappedPrompt(strippedBody, hasAssignedSlice, cappedHead, false)
    ) {
      return true;
    }
    if (cutTail !== undefined && cutTail.length > 0) {
      return strippedBody.endsWith(cutTail) || allParagraphsIn(cutTail, strippedBody);
    }
    return false;
  }

  const { text: head, hasAssignedSlice } = stripSwarmOpeningPrefix(truncatedParts[0] ?? "");
  const tail = (truncatedParts.at(-1) ?? "").trim();
  if (head === "" && tail === "") return false;

  if (
    (head === "" || allParagraphsIn(head, launchPrompt)) &&
    (tail === "" || allParagraphsIn(tail, launchPrompt))
  ) {
    return true;
  }
  if (
    cappedHead !== undefined &&
    cappedHead.length > 0 &&
    head !== "" &&
    headMatchesCappedPrompt(head, hasAssignedSlice, cappedHead, true)
  ) {
    return true;
  }
  if (cutTail !== undefined && cutTail.length > 0 && tail !== "") {
    if (cutTail.endsWith(tail) || tail.endsWith(cutTail) || allParagraphsIn(tail, cutTail)) {
      return true;
    }
  }
  return false;
}

/**
 * Index of the last step of the runtime's opening system messages that end with the launch prompt
 * the view already shows, or -1. A swarm worker's prompt arrives after a board-wake notice, and the
 * runtime orders its task and brief differently from the launch text, so each part must appear.
 */
function openingEnvelopeEnd(steps: ReadonlyArray<TranscriptStep>, launchPrompt: string): number {
  if (steps[0]?.step_index !== 0) return -1;
  if (launchPrompt === "") return steps[0].type === "SYSTEM_MESSAGE" ? 0 : -1;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (step.type === "CHECKPOINT") continue;
    if (step.type !== "SYSTEM_MESSAGE") return -1;
    if (matchesLaunchPrompt(step, launchPrompt)) return index;
  }
  return -1;
}

interface ProjectedSubagentLaunch {
  readonly childSessionId: string;
  readonly role?: string | undefined;
  readonly prompt?: string | undefined;
}

function matchProjectedSubagentLaunch(
  launches: Array<ProjectedSubagentLaunch>,
  call: NonNullable<TranscriptStep["tool_calls"]>[number],
  resultStep: TranscriptStep | undefined,
): boolean {
  const resultText = resultStep?.content ?? "";
  if (resultText.length > 0) {
    const bySession = launches.findIndex((candidate) =>
      resultText.includes(candidate.childSessionId),
    );
    if (bySession !== -1) {
      launches.splice(bySession, 1);
      return true;
    }
  }
  const callLaunches = antigravitySubagentLaunches(toolArguments(call.args));
  const callLaunch = callLaunches?.[0];
  if (callLaunch === undefined) return false;
  const callRole = callLaunch.role.trim();
  const callPrompt = callLaunch.prompt.trim();
  const byArgs = launches.findIndex(
    (candidate) =>
      (candidate.role === undefined || candidate.role === callRole) &&
      (candidate.prompt === undefined || candidate.prompt === callPrompt),
  );
  if (byArgs === -1) return false;
  launches.splice(byArgs, 1);
  return true;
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
    /** `contents` is a tail whose earlier steps were cut off. */
    readonly truncated?: boolean | undefined;
    /** Discoverable projected child launches whose `invoke_subagent` cards should be suppressed. */
    readonly projectedSubagentLaunches?: ReadonlyArray<ProjectedSubagentLaunch> | undefined;
  },
): ReadonlyArray<AcpSubagentTranscriptEntry> {
  const steps = parseTranscriptSteps(contents);
  const prefix = options.childPrefix ?? "";
  const label = options.childLabel?.trim() || undefined;
  const finalize = options.finalize === true;
  const launchPrompt = options.prompt.trim();
  const remainingLaunches =
    options.projectedSubagentLaunches === undefined
      ? undefined
      : [...options.projectedSubagentLaunches];
  const entries: Array<AcpSubagentTranscriptEntry> = [];
  let headCutOff = options.truncated === true;
  const openingEnd = openingEnvelopeEnd(steps, launchPrompt);

  for (let index = openingEnd + 1; index < steps.length; index += 1) {
    const step = steps[index]!;
    const createdAt = parseTranscriptTimestamp(step.created_at);

    if (step.type === "CHECKPOINT") continue;

    // Results at the head of a tail belong to a planner step that was cut off, so a failed one
    // is that step's failed tool call and not an error of its own.
    if (headCutOff && !NON_TOOL_RESULT_STEP_TYPES.has(step.type)) continue;
    headCutOff = false;

    if (step.type === "SYSTEM_MESSAGE") {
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
          if (
            remainingLaunches !== undefined &&
            toolCall.status !== "failed" &&
            call.name.trim().toLowerCase() === "invoke_subagent" &&
            (matchProjectedSubagentLaunch(remainingLaunches, call, resultStep) ||
              (resultStep === undefined && !finalize))
          ) {
            continue;
          }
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

// The runtime records each tool argument value as JSON text.
const decodeArgument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const toolArguments = (args: unknown) =>
  Predicate.isObject(args)
    ? Object.fromEntries(
        Object.entries(args).map(([key, value]) => [
          key,
          typeof value === "string" ? Option.getOrElse(decodeArgument(value), () => value) : value,
        ]),
      )
    : (args ?? {});

const capText = (value: string, limit: number) =>
  value.length <= limit ? value : `${value.slice(0, limit)}…`;

/** Skips the runtime's opening envelope around the launch prompt the view already shows. */
function transcriptSteps(
  contents: string,
  prompt: string,
): ReadonlyArray<OrchestrationV2NativeChildStep> {
  const steps = parseTranscriptSteps(contents);
  const launchPrompt = prompt.trim();
  const openingEnd = launchPrompt === "" ? -1 : openingEnvelopeEnd(steps, launchPrompt);
  return steps.slice(openingEnd + 1).map((step) => ({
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
  }));
}

/** Reads the tail of the transcript at the named child's own unlinked profile path. */
async function readChildTranscriptRaw(
  profileRoot: string,
  child: InvokeRecord["children"][number],
  byteCap: number,
) {
  const expected = (
    await antigravityManagedPath(
      profileRoot,
      [
        "antigravity-acp",
        "brain",
        child.conversationId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ],
      "file",
    )
  )?.path;
  if (expected === undefined) return undefined;
  if (child.logUri !== undefined) {
    let named: string;
    try {
      named = NodeURL.fileURLToPath(child.logUri);
    } catch {
      return undefined;
    }
    if ((await NodeFSP.realpath(named).catch(() => undefined)) !== expected) return undefined;
  }
  const handle = await NodeFSP.open(
    expected,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    const tailStart = Math.max(0, stat.size - byteCap);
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

async function readChildTranscript(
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

class AntigravityChildWorkReadError extends Schema.TaggedError<AntigravityChildWorkReadError>()(
  "AntigravityChildWorkReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read Antigravity subagent records.";
  }
}

async function resolveAntigravityInvokeRecord(
  profileRoot: string,
  input: {
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly childSessionId?: string | null | undefined;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
  },
): Promise<InvokeRecord | undefined> {
  const detached = await findDetachedInvokeRecord(
    profileRoot,
    input.rootSessionId,
    input.nativeTaskId,
  );
  if (detached !== undefined) return detached;
  if (input.childSessionId != null && NATIVE_ID.test(input.childSessionId)) {
    return {
      toolCallId: input.nativeTaskId,
      launches: [{ role: input.launch.title ?? "", prompt: input.launch.prompt }],
      children: [{ conversationId: input.childSessionId }],
    };
  }
  const databasePath = (
    await antigravityManagedPath(
      profileRoot,
      ["antigravity-acp", "conversations", `${input.rootSessionId}.db`],
      "file",
    )
  )?.path;
  if (databasePath === undefined) return undefined;
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    return findInvokeRecord(database, input);
  } finally {
    database.close();
  }
}

interface SubagentTranscript {
  readonly entries: ReadonlyArray<AcpSubagentTranscriptEntry>;
  readonly model?: string | undefined;
}

/** agy names the model a session ran only on its `PLANNER_RESPONSE` transcript steps. */
function latestPlannerModel(contents: string): string | undefined {
  const lines = contents.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const step = Option.getOrUndefined(decodeTranscriptLine(lines[index]!));
    const model = step?.type === "PLANNER_RESPONSE" ? step.model?.trim() : undefined;
    if (model) return model;
  }
  return undefined;
}

/**
 * Reads standard timeline entries (thinking, typed tool calls, messages, errors) from the native
 * Antigravity child transcript(s) launched by a subagent call. Fails closed to an empty array.
 */
export const readAntigravitySubagentTranscript = Effect.fn("readAntigravitySubagentTranscript")(
  function* (input: {
    readonly profileDirectory: string;
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly childSessionId?: string | null | undefined;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
    readonly finalize?: boolean | undefined;
    readonly depth?: number | undefined;
  }): Effect.fn.Return<SubagentTranscript> {
    if (!NATIVE_ID.test(input.rootSessionId)) return { entries: [] };
    const read = async (): Promise<SubagentTranscript> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return { entries: [] };
      const record = await resolveAntigravityInvokeRecord(profileRoot, input);
      if (record === undefined) return { entries: [] };
      const { launches, children } = record;
      const byteCap = Math.min(
        TRANSCRIPT_BYTE_CAP,
        Math.floor(BATCH_TRANSCRIPT_BYTES / Math.max(1, children.length)),
      );
      const multiChild = children.length > 1;
      const canProjectDescendants = (input.depth ?? 0) < MAX_DESCENDANT_DEPTH;
      const perChild = await Promise.all(
        children.map(async (child, index) => {
          const raw = await readChildTranscriptRaw(profileRoot, child, byteCap).catch(
            () => undefined,
          );
          if (raw === undefined || raw.contents.length === 0)
            return { entries: [], model: undefined };
          const launch = launches[index];
          const projectedSubagentLaunches =
            canProjectDescendants && raw.contents.includes("invoke_subagent")
              ? await readProjectedChildLaunches(profileRoot, child.conversationId)
              : undefined;
          // Prefix even a lone child, so its item ids hold when a sibling appears later.
          const entries = transcriptToSubagentEntries(raw.contents, {
            prompt: launch?.prompt ?? input.launch.prompt,
            childPrefix: `${child.conversationId}:`,
            childLabel: multiChild ? launch?.role || child.conversationId : undefined,
            finalize: input.finalize,
            truncated: raw.truncated,
            projectedSubagentLaunches,
          }).map((entry) => ({ ...entry, childKey: child.conversationId }));
          return { entries, model: latestPlannerModel(raw.contents) };
        }),
      );
      // A batch's children share one subagent record, so it names a model only when they agree.
      const models = new Set(perChild.flatMap((child) => child.model ?? []));
      const model = models.size === 1 ? [...models][0] : undefined;
      if (!multiChild) return { entries: perChild.flatMap((child) => child.entries), model };
      // Undated entries inherit their child's previous timestamp so the comparator stays total.
      const entries = perChild
        .flatMap((child) => {
          let lastMs = 0;
          return child.entries.map((entry) => {
            lastMs =
              entry.createdAt === undefined ? lastMs : DateTime.toEpochMillis(entry.createdAt);
            return { entry, ms: lastMs };
          });
        })
        .map((keyed, position) => ({ ...keyed, position }))
        .sort((left, right) => left.ms - right.ms || left.position - right.position)
        .map(({ entry }) => entry);
      return { entries, model };
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed((): SubagentTranscript => ({ entries: [] })));
  },
);

/** Children a subagent tool call launched, proven by the parent's own session record. */
export const readAntigravityChildWork = Effect.fn("readAntigravityChildWork")(function* (input: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  readonly nativeTaskId: string;
  readonly launch: BatchLaunch;
  /** The thread's other Antigravity batches from this instance. */
  readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
}) {
  if (!NATIVE_ID.test(input.rootSessionId)) return [];
  const resolved = yield* Effect.tryPromise({
    try: async () => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return undefined;
      const record = await resolveAntigravityInvokeRecord(profileRoot, input);
      return record === undefined ? undefined : { profileRoot, record };
    },
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  });
  if (resolved === undefined) return [];
  const { profileRoot } = resolved;
  const { launches, children } = resolved.record;
  // One budget for the whole batch, so the response stays small however many children ran.
  const byteCap = Math.min(
    TRANSCRIPT_BYTE_CAP,
    Math.floor(BATCH_TRANSCRIPT_BYTES / Math.max(1, children.length)),
  );
  return yield* Effect.forEach(
    children,
    (child, index) =>
      Effect.tryPromise({
        try: async (): Promise<OrchestrationV2NativeChildWork> => {
          const transcript = await readChildTranscript(
            profileRoot,
            child,
            launches[index]?.prompt ?? "",
            byteCap,
          ).catch(() => undefined);
          return {
            conversationId: child.conversationId,
            role: launches[index]?.role ?? "",
            prompt: launches[index]?.prompt ?? "",
            steps: transcript?.steps ?? null,
            truncated: transcript?.truncated ?? false,
          };
        },
        catch: (cause) => new AntigravityChildWorkReadError({ cause }),
      }),
    { concurrency: "unbounded" },
  );
});

const decodeChildMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      sender: Schema.String,
      timestamp: Schema.optional(Schema.String),
      priority: Schema.optional(Schema.String),
      content: Schema.optional(Schema.String),
      sourceMetadata: Schema.optional(
        Schema.Struct({
          conversationId: Schema.optional(Schema.String),
          tool: Schema.optional(
            Schema.Struct({
              conversationId: Schema.optional(Schema.String),
              toolCall: Schema.optional(
                Schema.Struct({
                  id: Schema.String,
                  name: Schema.String,
                  argumentsJson: Schema.optional(Schema.String),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
);

const decodeDetachedSubagent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      conversationId: Schema.optional(Schema.String),
      state: Schema.optional(Schema.String),
      subagentDescriptor: Schema.optional(
        Schema.Struct({
          role: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
);

/** Reads one direct file inside an already-verified managed directory without following links. */
async function readManagedChildFile(
  directoryPath: string,
  name: string,
  maxBytes = MAX_STEP_BYTES,
): Promise<string | undefined> {
  const filePath = NodePath.join(directoryPath, name);
  const info = await NodeFSP.lstat(filePath).catch(() => undefined);
  if (info === undefined || info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) {
    return undefined;
  }
  const handle = await NodeFSP.open(
    filePath,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  ).catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const stat = await handle.stat().catch(() => undefined);
    if (stat === undefined || !stat.isFile() || stat.size > maxBytes) return undefined;
    return await handle.readFile("utf8").catch(() => undefined);
  } finally {
    await handle.close();
  }
}

type ChildMessage = Option.Option.Value<ReturnType<typeof decodeChildMessage>>;

/** Streams a conversation's inbox in bounded batches. Throws past a bound or on an unreadable file. */
async function forEachInboxMessage(
  profileRoot: string,
  conversationId: string,
  onMessage: (message: ChildMessage) => void,
): Promise<void> {
  const directory = ["antigravity-acp", "brain", conversationId, ".system_generated", "messages"];
  const inbox = await antigravityManagedPath(profileRoot, directory, "directory");
  if (inbox === undefined) return;
  // `read.json` is the runtime's read receipts, not a message.
  const names = (await NodeFSP.readdir(inbox.path)).filter(
    (name) => name.endsWith(".json") && name !== "read.json",
  );
  if (names.length > MAX_MESSAGE_FILES) throw new Error("Too many messages");
  for (let offset = 0; offset < names.length; offset += INBOX_READ_CONCURRENCY) {
    const batch = await Promise.all(
      names.slice(offset, offset + INBOX_READ_CONCURRENCY).map(async (name) => {
        const raw = await readManagedChildFile(inbox.path, name);
        if (raw === undefined) throw new Error("Unreadable");
        return Option.getOrThrow(decodeChildMessage(raw));
      }),
    );
    for (const message of batch) {
      onMessage(message);
    }
  }
}

/** A conversation's inbox. Throws past a bound or on a file it cannot read, so nothing is proven. */
async function readInbox(
  profileRoot: string,
  conversationId: string,
): Promise<ReadonlyArray<ChildMessage>> {
  const messages: Array<ChildMessage> = [];
  await forEachInboxMessage(profileRoot, conversationId, (message) => {
    messages.push(message);
  });
  return messages;
}

async function listDetachedChildIds(
  profileRoot: string,
  rootSessionId: string,
): Promise<ReadonlyArray<string> | undefined> {
  const children = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", rootSessionId, ".system_generated", "subagents"],
    "directory",
  );
  if (children === undefined) return undefined;
  const entries = await NodeFSP.readdir(children.path).catch(() => undefined);
  if (entries === undefined) return undefined;
  const childIds = entries.flatMap((name) =>
    name.endsWith(".json") && NATIVE_ID.test(name.slice(0, -5)) ? [name.slice(0, -5)] : [],
  );
  return childIds.length > MAX_DETACHED_CHILDREN ? undefined : childIds;
}

function detachedLaunchCall(message: ChildMessage, rootSessionId: string) {
  const tool = message.sourceMetadata?.tool;
  const call = tool?.toolCall;
  return message.sender === rootSessionId &&
    (tool?.conversationId === undefined || tool.conversationId === rootSessionId) &&
    (call?.name === "invoke_subagent" || call?.name === "swarm")
    ? call
    : undefined;
}

const messageTime = (message: ChildMessage, missing: number) => {
  const time = message.timestamp === undefined ? Number.NaN : Date.parse(message.timestamp);
  return Number.isNaN(time) ? missing : time;
};

// agy writes one of these to the parent when a server restart or the user's Stop ends every
// subagent and background task. It leaves the stopped children's records ALIVE.
const STOP_NOTICE_REASONS = [
  "stopped due to server restart",
  "stopped due to user force cancellation",
] as const;

// A child's idle report quotes its last response, so only a notice that names no child counts.
const isStopNotice = (message: ChildMessage) =>
  message.sender === "system" &&
  message.sourceMetadata?.conversationId === undefined &&
  (message.content ?? "").startsWith("[Notice]") &&
  STOP_NOTICE_REASONS.some((reason) => message.content?.includes(reason));

/**
 * Latest report per child in the parent's inbox (an undated report counts as the latest), and
 * when agy last told the parent that it stopped all of its subagents.
 */
async function readParentInbox(profileRoot: string, rootSessionId: string) {
  const reported = new Map<string | undefined, number>();
  let stoppedAt: number | undefined;
  await forEachInboxMessage(profileRoot, rootSessionId, (message) => {
    // A child that ends its turn without send_message is reported by the runtime's
    // "has gone idle" notice, which names the child only in its metadata.
    const childId =
      message.sender === "system" ? message.sourceMetadata?.conversationId : message.sender;
    const time = messageTime(message, Number.POSITIVE_INFINITY);
    reported.set(childId, Math.max(reported.get(childId) ?? Number.NEGATIVE_INFINITY, time));
    const noticeAt = isStopNotice(message) ? messageTime(message, Number.NaN) : Number.NaN;
    if (!Number.isNaN(noticeAt)) stoppedAt = Math.max(stoppedAt ?? noticeAt, noticeAt);
  });
  return { reported, stoppedAt };
}

type ParentInbox = Awaited<ReturnType<typeof readParentInbox>>;

function parentInboxReader(profileRoot: string, rootSessionId: string) {
  let inbox: Promise<ParentInbox | null> | undefined;
  return () => (inbox ??= readParentInbox(profileRoot, rootSessionId).catch(() => null));
}

/**
 * A reported child is at work again once its parent, or any agent above it, writes to it
 * (e.g. `send_message`) after its report.
 */
function instructedSinceReport(
  reported: ReadonlyMap<string | undefined, number>,
  childId: string,
  childInbox: ReadonlyArray<ChildMessage>,
  ancestorIds: ReadonlyArray<string>,
) {
  const lastReport = reported.get(childId);
  if (lastReport === undefined) return true;
  return childInbox.some(
    (message) =>
      ancestorIds.includes(message.sender) &&
      messageTime(message, Number.NEGATIVE_INFINITY) > lastReport,
  );
}

const MAX_DESCENDANT_DEPTH = 4;

const maxDefined = (left: number | undefined, right: number | undefined) =>
  left === undefined ? right : right === undefined ? left : Math.max(left, right);

const scopedDetachedTaskId = (
  rootSessionId: string,
  parentSessionId: string,
  callId: string,
): string => (parentSessionId === rootSessionId ? callId : `${parentSessionId}:${callId}`);

async function readProjectedChildLaunches(
  profileRoot: string,
  parentSessionId: string,
): Promise<ReadonlyArray<ProjectedSubagentLaunch>> {
  const childIds = await listDetachedChildIds(profileRoot, parentSessionId);
  if (childIds === undefined || childIds.length === 0) return [];
  const launches: Array<ProjectedSubagentLaunch> = [];
  for (const childId of childIds) {
    const record = await readDetachedSubagent(profileRoot, parentSessionId, childId);
    if (record === undefined) continue;
    const inbox = await readInbox(profileRoot, childId).catch(() => undefined);
    const launchMessage = inbox?.find(
      (message) => detachedLaunchCall(message, parentSessionId)?.name === "invoke_subagent",
    );
    const launchCall = launchMessage?.sourceMetadata?.tool?.toolCall;
    if (launchCall === undefined) continue;
    const args =
      launchCall.argumentsJson === undefined
        ? undefined
        : Option.getOrUndefined(decodeArgument(launchCall.argumentsJson));
    const parsed = antigravitySubagentLaunches(args)?.[0];
    const role = parsed?.role.trim() || undefined;
    const prompt = (parsed?.prompt ?? launchMessage?.content ?? "").trim() || undefined;
    launches.push({ childSessionId: childId, role, prompt });
  }
  return launches;
}

/** Verifies `targetId` is a real detached descendant of `rootSessionId` within depth/size bounds. */
async function isDetachedDescendant(
  profileRoot: string,
  rootSessionId: string,
  targetId: string,
): Promise<boolean> {
  if (!NATIVE_ID.test(targetId) || targetId === rootSessionId) return false;
  const visited = new Set<string>([rootSessionId]);
  let remaining = MAX_DETACHED_CHILDREN;
  const rootSwarmMembers = await readDiskSwarmMembersByConversationId(profileRoot, rootSessionId);
  const search = async (parentId: string, depth: number): Promise<boolean> => {
    if (depth > MAX_DESCENDANT_DEPTH || remaining <= 0) return false;
    const childIds = await listDetachedChildIds(profileRoot, parentId);
    const candidates: Array<string> = [];
    if (depth === 0) {
      for (const convId of rootSwarmMembers.keys()) candidates.push(convId);
    }
    for (const childId of childIds ?? []) candidates.push(childId);
    if (candidates.length === 0) return false;
    for (const childId of candidates) {
      if (visited.has(childId) || remaining <= 0) continue;
      visited.add(childId);
      remaining -= 1;
      if (childId === targetId) return true;
      if (depth < MAX_DESCENDANT_DEPTH && (await search(childId, depth + 1))) {
        return true;
      }
    }
    return false;
  };
  return search(rootSessionId, 0);
}

interface ScannedDetachedSubagent {
  readonly childSessionId: string;
  readonly parentSessionId: string;
  readonly parentNativeTaskId: string | null;
  readonly depth: number;
  readonly record: Option.Option.Value<ReturnType<typeof decodeDetachedSubagent>> | undefined;
  readonly swarmMember: DiskSwarmMember | undefined;
  readonly childInbox: ReadonlyArray<ChildMessage> | undefined;
  readonly launchCallId: string | undefined;
  readonly launchName: string | undefined;
  readonly launchArgumentsJson: string | undefined;
  readonly launchContent: string | undefined;
  readonly nativeTaskId: string | undefined;
  readonly activityToken: string | undefined;
  readonly selfWorking: boolean;
  readonly atWork: boolean;
  readonly parked: boolean;
  readonly ended: boolean;
  readonly status: "running" | "idle" | "interrupted";
  readonly children: ReadonlyArray<ScannedDetachedSubagent>;
}

interface DetachedSubagentTreeScan {
  readonly nodes: ReadonlyArray<ScannedDetachedSubagent>;
  readonly swarmMembers: ReadonlyMap<string, DiskSwarmMember>;
  readonly rootHasRecords: boolean;
}

const detachedSubagentTreeScanCache = new WeakMap<
  object,
  {
    readonly rootSessionId: string;
    readonly readKilledInboxes: boolean;
    readonly scan: Promise<DetachedSubagentTreeScan>;
  }
>();

function cachedScanDetachedSubagentTree(
  profileRoot: string,
  rootSessionId: string,
  options?: {
    readonly skipInboxForKilled?: ReadonlySet<string> | undefined;
    readonly swarmMembers?: ReadonlyMap<string, DiskSwarmMember> | undefined;
    readonly readKilledInboxes?: boolean | undefined;
    readonly reconcileToken?: object | undefined;
  },
): Promise<DetachedSubagentTreeScan> {
  const token = options?.reconcileToken;
  const readKilledInboxes = options?.readKilledInboxes !== false;
  if (token !== undefined) {
    const cached = detachedSubagentTreeScanCache.get(token);
    if (
      cached !== undefined &&
      cached.rootSessionId === rootSessionId &&
      (cached.readKilledInboxes || !readKilledInboxes)
    ) {
      return cached.scan;
    }
  }
  const scan = scanDetachedSubagentTree(profileRoot, rootSessionId, options);
  if (token !== undefined) {
    detachedSubagentTreeScanCache.set(token, { rootSessionId, readKilledInboxes, scan });
  }
  return scan;
}

/**
 * Recursively scans detached `subagents/` trees (and root swarm roster members) up to
 * `MAX_DESCENDANT_DEPTH` below L1, propagating stop notices and kills top-down and live descendant
 * work bottom-up so an ancestor never settles while any descendant is still running.
 */
async function scanDetachedSubagentTree(
  profileRoot: string,
  rootSessionId: string,
  options?: {
    readonly skipInboxForKilled?: ReadonlySet<string> | undefined;
    readonly swarmMembers?: ReadonlyMap<string, DiskSwarmMember> | undefined;
    readonly readKilledInboxes?: boolean | undefined;
  },
): Promise<{
  readonly nodes: ReadonlyArray<ScannedDetachedSubagent>;
  readonly swarmMembers: ReadonlyMap<string, DiskSwarmMember>;
  readonly rootHasRecords: boolean;
}> {
  const rootChildIds = await listDetachedChildIds(profileRoot, rootSessionId);
  const swarmMembers =
    options?.swarmMembers ??
    (await readDiskSwarmMembersByConversationId(profileRoot, rootSessionId));
  if (rootChildIds === undefined && swarmMembers.size === 0) {
    return { nodes: [], swarmMembers, rootHasRecords: false };
  }
  const visited = new Set<string>([rootSessionId]);
  let totalVisited = 0;
  const parentInboxCache = new Map<string, Promise<ParentInbox | null>>();
  const getParentInbox = (parentId: string) => {
    let cached = parentInboxCache.get(parentId);
    if (cached === undefined) {
      cached = readParentInbox(profileRoot, parentId).catch(() => null);
      parentInboxCache.set(parentId, cached);
    }
    return cached;
  };
  const inboxCache = new Map<string, Promise<ReadonlyArray<ChildMessage> | undefined>>();
  const getInbox = (conversationId: string) => {
    let cached = inboxCache.get(conversationId);
    if (cached === undefined) {
      cached = readInbox(profileRoot, conversationId).catch(() => undefined);
      inboxCache.set(conversationId, cached);
    }
    return cached;
  };

  const scanChildren = async (
    parentId: string,
    parentNativeTaskId: string | null,
    ancestorIds: ReadonlyArray<string>,
    depth: number,
    inheritedStoppedAt: number | undefined,
    ancestorKilled: boolean,
  ): Promise<ReadonlyArray<ScannedDetachedSubagent>> => {
    const candidateIds: Array<string> = [];
    const seenCandidates = new Set<string>();
    const addCandidate = (id: string) => {
      if (seenCandidates.has(id) || visited.has(id)) return;
      seenCandidates.add(id);
      candidateIds.push(id);
    };
    if (depth === 0) {
      let swarmCount = 0;
      for (const convId of swarmMembers.keys()) {
        if (swarmCount >= MAX_DETACHED_CHILDREN) break;
        swarmCount += 1;
        addCandidate(convId);
      }
      for (const convId of rootChildIds ?? []) addCandidate(convId);
    } else {
      const nestedIds = await listDetachedChildIds(profileRoot, parentId);
      for (const convId of nestedIds ?? []) addCandidate(convId);
    }
    if (candidateIds.length === 0) return [];

    const result: Array<ScannedDetachedSubagent> = [];
    for (const childId of candidateIds) {
      if (visited.has(childId) || totalVisited >= MAX_DETACHED_CHILDREN) continue;
      visited.add(childId);
      totalVisited += 1;

      const swarmMember = swarmMembers.get(childId);
      const record = await readDetachedSubagent(profileRoot, parentId, childId);
      if (record === undefined && (depth > 0 || swarmMember === undefined)) continue;

      const recordKilled = record?.state === "SUBAGENT_STATE_KILLED";
      const effectiveKilled = ancestorKilled || recordKilled;
      const swarmDead = swarmMember !== undefined && (swarmMember.killed || swarmMember.stopped);
      const needInboxForKilled =
        options?.readKilledInboxes !== false && options?.skipInboxForKilled?.has(childId) !== true;
      const childInbox =
        (effectiveKilled || swarmDead) && !needInboxForKilled ? undefined : await getInbox(childId);

      const expectedLaunchName = swarmMember === undefined ? "invoke_subagent" : "swarm";
      const launchMessage = childInbox?.find(
        (message) => detachedLaunchCall(message, parentId)?.name === expectedLaunchName,
      );
      const launchCall = launchMessage?.sourceMetadata?.tool?.toolCall;
      const nativeTaskId =
        launchCall !== undefined
          ? scopedDetachedTaskId(rootSessionId, parentId, launchCall.id)
          : swarmMember !== undefined
            ? `swarm:${childId}`
            : undefined;

      let parentInbox: ParentInbox | null | undefined;
      const loadParentInbox = async () => {
        if (parentInbox === undefined) parentInbox = await getParentInbox(parentId);
        return parentInbox;
      };

      let effectiveStoppedAt = inheritedStoppedAt;
      let selfWorking = false;
      let selfParked = false;
      let selfEnded = false;

      if (effectiveKilled || swarmDead) {
        selfEnded = true;
      } else if (swarmMember !== undefined) {
        const loadedParent = await loadParentInbox();
        effectiveStoppedAt = maxDefined(inheritedStoppedAt, loadedParent?.stoppedAt);
        if (
          swarmMember.working &&
          effectiveStoppedAt !== undefined &&
          (await stoppedSwarmWorker(
            profileRoot,
            childId,
            () =>
              Promise.resolve({
                reported: loadedParent?.reported ?? new Map(),
                stoppedAt: effectiveStoppedAt,
              }),
            childInbox,
          ))
        ) {
          selfEnded = true;
        } else if (swarmMember.working) {
          selfWorking = true;
        } else if (swarmMember.parked) {
          selfParked = true;
        }
      } else {
        const loadedParent = await loadParentInbox();
        if (loadedParent !== null) {
          effectiveStoppedAt = maxDefined(inheritedStoppedAt, loadedParent.stoppedAt);
          if (childInbox !== undefined) {
            const instructed = instructedSinceReport(
              loadedParent.reported,
              childId,
              childInbox,
              ancestorIds,
            );
            if (instructed) {
              const stopped =
                effectiveStoppedAt !== undefined &&
                (await stoppedByNotice(profileRoot, childId, childInbox, effectiveStoppedAt));
              if (stopped) {
                selfEnded = true;
              } else {
                selfWorking = true;
              }
            }
          }
        }
      }

      const nextParentNativeTaskId = nativeTaskId ?? null;
      const children =
        depth < MAX_DESCENDANT_DEPTH
          ? await scanChildren(
              childId,
              nextParentNativeTaskId,
              [...ancestorIds, childId],
              depth + 1,
              effectiveStoppedAt,
              effectiveKilled || swarmDead,
            )
          : [];
      const descendantWorking = children.some((child) => child.atWork);
      const atWork = !effectiveKilled && !swarmDead && (selfWorking || descendantWorking);
      const parked = !atWork && !effectiveKilled && !swarmDead && !selfEnded && selfParked;
      const ended = effectiveKilled || swarmDead || (!atWork && !parked && selfEnded);
      const status: "running" | "idle" | "interrupted" = atWork
        ? "running"
        : parked
          ? "idle"
          : ended
            ? "interrupted"
            : "idle";
      const descendantIds = new Set<string>();
      const collectDescendants = (list: ReadonlyArray<ScannedDetachedSubagent>) => {
        for (const child of list) {
          descendantIds.add(child.childSessionId);
          collectDescendants(child.children);
        }
      };
      collectDescendants(children);
      // Track only genuine incoming wakes directed at this node, excluding outgoing reports and descendant replies.
      const selfWakeMessages = (childInbox ?? []).filter((message) =>
        swarmMember !== undefined
          ? message.priority !== LOW_PRIORITY_MESSAGE &&
            message.sender !== childId &&
            !descendantIds.has(message.sender)
          : ancestorIds.includes(message.sender),
      );
      const selfWakeLatestAt = selfWakeMessages.reduce(
        (latest, message) => Math.max(latest, messageTime(message, 0)),
        0,
      );
      const activityToken =
        childInbox === undefined ? undefined : `${selfWakeMessages.length}:${selfWakeLatestAt}`;

      result.push({
        childSessionId: childId,
        parentSessionId: parentId,
        parentNativeTaskId: depth === 0 ? null : parentNativeTaskId,
        depth,
        record,
        swarmMember,
        childInbox,
        launchCallId: launchCall?.id,
        launchName: launchCall?.name,
        launchArgumentsJson: launchCall?.argumentsJson,
        launchContent: launchMessage?.content,
        nativeTaskId,
        activityToken,
        selfWorking,
        atWork,
        parked,
        ended,
        status,
        children,
      });
    }
    return result;
  };

  const nodes = await scanChildren(rootSessionId, null, [rootSessionId], 0, undefined, false);
  return { nodes, swarmMembers, rootHasRecords: true };
}

function describeScannedDetachedSubagent(node: ScannedDetachedSubagent): {
  readonly title: string;
  readonly prompt: string;
} {
  const args =
    node.launchArgumentsJson === undefined
      ? undefined
      : Option.getOrUndefined(decodeArgument(node.launchArgumentsJson));
  const descriptorLabel =
    swarmRoleLabel(node.record?.subagentDescriptor?.role) ??
    (node.swarmMember !== undefined && node.swarmMember.name.trim().length > 0
      ? `@${node.swarmMember.name.trim()}`
      : undefined);
  const argLaunches = antigravitySubagentLaunches(args);
  const launches =
    node.swarmMember !== undefined && descriptorLabel !== undefined
      ? [
          argLaunches?.find((entry) => entry.role.startsWith(descriptorLabel)) ?? {
            role: descriptorLabel,
            prompt: node.launchContent ?? argLaunches?.[0]?.prompt ?? "",
          },
        ]
      : (argLaunches ?? [
          {
            role:
              descriptorLabel ??
              node.record?.subagentDescriptor?.role ??
              ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
            prompt: node.launchContent ?? "",
          },
        ]);
  return describeAntigravitySubagentLaunches(launches);
}

function swarmRoleLabel(descriptorRole: string | undefined): string | undefined {
  const trimmed = descriptorRole?.trim() ?? "";
  const match = /^Swarm Worker \((.+)\)$/.exec(trimmed);
  return match?.[1] !== undefined ? `@${match[1].trim()}` : undefined;
}

const decodeSwarmRoster = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      members: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            conversation_id: Schema.optional(Schema.String),
            role: Schema.optional(Schema.String),
            killed: Schema.optional(Schema.Boolean),
            desired_state: Schema.optional(Schema.String),
            phase: Schema.optional(Schema.String),
            wake_mode: Schema.optional(Schema.String),
          }),
        ),
      ),
    }),
  ),
);

interface DiskSwarmMember {
  readonly name: string;
  readonly role: string;
  readonly killed: boolean;
  readonly parked: boolean;
  readonly stopped: boolean;
  readonly working: boolean;
}

const BACKGROUND_TASK_STARTED = /^Tool is running as a background task with task id: (\S+)$/mu;
const BACKGROUND_TASK_FINISHED = /^Task id "([^"]+)" (?:finished|was cancel(?:l)?ed) with result:/u;
const BACKGROUND_TASKS_STOPPED_NOTICE =
  /^\[Notice\] All your subagents and background tasks have been stopped\b/u;
const BACKGROUND_TASK_CANCELLED =
  /^(?:Created At: .*\nCompleted At: .*\n)*Task "([^"]+)" cancelled\.\s*$/u;
const BACKGROUND_TASK_LOG_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const RUNNING_STEP_STATUSES = new Set(["RUNNING", "PENDING", "IN_PROGRESS"]);
const isRunningStep = (step: TranscriptStep) =>
  RUNNING_STEP_STATUSES.has(step.status?.trim().toUpperCase() ?? "");
const recordedSince = (step: TranscriptStep, agentStartedAt: number) => {
  const createdAt = parseTranscriptTimestamp(step.created_at);
  return createdAt !== undefined && DateTime.toEpochMillis(createdAt) >= agentStartedAt;
};

/**
 * The task a system finish notice is from. The notice's header is its first `[Message] ` line,
 * and the task sends it itself, so the sender is the task id. The result text after it can quote
 * anything.
 */
function finishedBackgroundTask(content: string): string | "all" | undefined {
  const start = content.startsWith("[Message] ") ? 0 : content.indexOf("\n[Message] ") + 1;
  if (start === 0 && !content.startsWith("[Message] ")) return undefined;
  const end = content.indexOf("\n", start);
  const header = content.slice(start, end === -1 ? undefined : end);
  const contentAt = header.indexOf(" content=");
  if (contentAt === -1) return undefined;
  const sender = header
    .slice(0, contentAt)
    .split(" ")
    .find((field) => field.startsWith("sender="))
    ?.slice("sender=".length);
  const body = header.slice(contentAt + " content=".length);
  if (sender === "system" && BACKGROUND_TASKS_STOPPED_NOTICE.test(body)) return "all";
  const taskId = BACKGROUND_TASK_FINISHED.exec(body)?.[1];
  return taskId !== undefined && taskId === sender ? taskId : undefined;
}

function commandCallMetadata(call: NonNullable<TranscriptStep["tool_calls"]>[number] | undefined): {
  readonly isDaemon: boolean;
  readonly command?: string;
} {
  if (call === undefined || !EXECUTE_TOOL_NAMES.has(call.name.trim().toLowerCase())) {
    return { isDaemon: false };
  }
  const args = toolArguments(call.args);
  if (!Predicate.isObject(args)) return { isDaemon: false };
  const record = args as Record<string, unknown>;
  const command = stringField(record, ["CommandLine", "command_line", "commandLine", "command"]);
  return {
    isDaemon: record.IsDaemon === true,
    ...(command === undefined ? {} : { command }),
  };
}

interface TrackedBackgroundTask {
  readonly createdAtMs: number;
  readonly isDaemon: boolean;
  readonly command?: string;
}

interface TranscriptBackgroundTaskCursor {
  readonly dev: number;
  readonly ino: number;
  offset: number;
  anchor: Uint8Array;
  calls: ReadonlyArray<NonNullable<TranscriptStep["tool_calls"]>[number]>;
  resultIndex: number;
  readonly live: Map<string, TrackedBackgroundTask>;
  readonly terminated: Map<string, TrackedBackgroundTask>;
}

const MAX_BACKGROUND_TRANSCRIPT_SCAN_BYTES = 32 * 1024 * 1024;
const BACKGROUND_TRANSCRIPT_CHUNK_BYTES = 64 * 1024;
const BACKGROUND_TRANSCRIPT_ANCHOR_BYTES = 64;
const MAX_CACHED_BACKGROUND_CURSORS = 32;
const MAX_TRACKED_TERMINATED_BACKGROUND_TASKS = 512;
const backgroundTranscriptCursors = new Map<string, TranscriptBackgroundTaskCursor>();

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
};

const recordTerminatedBackgroundTask = (
  terminated: Map<string, TrackedBackgroundTask>,
  taskId: string,
  entry: TrackedBackgroundTask,
) => {
  terminated.delete(taskId);
  terminated.set(taskId, entry);
  if (terminated.size > MAX_TRACKED_TERMINATED_BACKGROUND_TASKS) {
    const oldest = terminated.keys().next().value;
    if (oldest !== undefined) terminated.delete(oldest);
  }
};

function applyBackgroundTaskStep(
  cursor: Pick<TranscriptBackgroundTaskCursor, "calls" | "resultIndex" | "live"> & {
    readonly terminated?: Map<string, TrackedBackgroundTask>;
  },
  step: TranscriptStep,
): void {
  if (step.type === "CHECKPOINT") return;
  // Results pair 1-to-1 with the planner's calls in order, as in the transcript projection.
  if (NON_TOOL_RESULT_STEP_TYPES.has(step.type)) {
    cursor.calls = step.type === "PLANNER_RESPONSE" ? (step.tool_calls ?? []) : [];
    cursor.resultIndex = 0;
    const finished =
      step.type === "SYSTEM_MESSAGE" && step.content !== undefined
        ? finishedBackgroundTask(step.content)
        : undefined;
    if (finished === "all") {
      if (cursor.terminated !== undefined) {
        for (const [id, entry] of cursor.live) {
          recordTerminatedBackgroundTask(cursor.terminated, id, entry);
        }
      }
      cursor.live.clear();
    } else if (finished !== undefined) {
      const existing = cursor.live.get(finished);
      if (existing !== undefined) {
        if (cursor.terminated !== undefined) {
          recordTerminatedBackgroundTask(cursor.terminated, finished, existing);
        }
        cursor.live.delete(finished);
      }
    }
    return;
  }
  const call = cursor.calls[cursor.resultIndex];
  cursor.resultIndex += 1;
  const content = step.content;
  if (content === undefined) return;
  if (call?.name === "manage_task") {
    const cancelled = BACKGROUND_TASK_CANCELLED.exec(content)?.[1];
    if (cancelled !== undefined) {
      const existing = cursor.live.get(cancelled);
      if (existing !== undefined) {
        if (cursor.terminated !== undefined) {
          recordTerminatedBackgroundTask(cursor.terminated, cancelled, existing);
        }
        cursor.live.delete(cancelled);
      }
    }
    return;
  }
  if (!isRunningStep(step)) return;
  const createdAt = parseTranscriptTimestamp(step.created_at);
  if (createdAt === undefined) return;
  const taskId = BACKGROUND_TASK_STARTED.exec(content)?.[1];
  if (taskId === undefined) return;
  const meta = commandCallMetadata(call);
  cursor.terminated?.delete(taskId);
  cursor.live.set(taskId, {
    createdAtMs: DateTime.toEpochMillis(createdAt),
    isDaemon: meta.isDaemon,
    ...(meta.command === undefined ? {} : { command: meta.command }),
  });
}

/**
 * agy returns a backgrounded command to the model as a `RUNNING` step that names a task id,
 * and never rewrites that step. The end arrives later as a system finish notice or as the result
 * of a `manage_task` cancel call. A task announced before `agentStartedAt` belonged to an earlier
 * agent process and died with it.
 */
function hasLiveBackgroundTask(steps: ReadonlyArray<TranscriptStep>, agentStartedAt: number) {
  const state = {
    calls: [] as ReadonlyArray<NonNullable<TranscriptStep["tool_calls"]>[number]>,
    resultIndex: 0,
    live: new Map<string, TrackedBackgroundTask>(),
  };
  for (const step of steps) {
    applyBackgroundTaskStep(state, step);
  }
  for (const entry of state.live.values()) {
    if (entry.createdAtMs >= agentStartedAt) return true;
  }
  return false;
}

async function readDiskSwarmMembersByConversationId(
  profileRoot: string,
  rootSessionId: string,
): Promise<ReadonlyMap<string, DiskSwarmMember>> {
  const file = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", rootSessionId, ".system_generated", "swarm", "members.json"],
    "file",
  );
  if (file === undefined || file.info.size > MAX_STEP_BYTES) return new Map();
  const raw = await NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
  if (raw === undefined) return new Map();
  const decoded = Option.getOrUndefined(decodeSwarmRoster(raw));
  const members = decoded?.members;
  if (members === undefined) return new Map();
  const byConversation = new Map<string, DiskSwarmMember>();
  for (const [name, member] of Object.entries(members)) {
    const convId = member.conversation_id;
    if (convId === undefined || convId === rootSessionId || !NATIVE_ID.test(convId)) continue;
    const role = member.role ?? "worker";
    if (role === "coordinator") continue;
    const killed =
      member.killed === true || member.desired_state === "KILLED" || member.phase === "KILLED";
    const stopped = member.desired_state === "STOPPED" || member.phase === "STOPPED";
    const parked = member.wake_mode === "mentions" || member.wake_mode === "anything";
    const working =
      !killed &&
      member.wake_mode === "working" &&
      (member.desired_state === undefined || member.desired_state === "RUNNING") &&
      (member.phase === undefined || member.phase === "RUNNING");
    byConversation.set(convId, { name, role, killed, parked, stopped, working });
  }
  return byConversation;
}

async function readDetachedSubagent(profileRoot: string, rootSessionId: string, childId: string) {
  const file = await antigravityManagedPath(
    profileRoot,
    [
      "antigravity-acp",
      "brain",
      rootSessionId,
      ".system_generated",
      "subagents",
      `${childId}.json`,
    ],
    "file",
  );
  if (file === undefined || file.info.size > MAX_STEP_BYTES) return undefined;
  const contents = await NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
  if (contents === undefined) return undefined;
  const record = Option.getOrUndefined(decodeDetachedSubagent(contents));
  return record !== undefined &&
    (record.conversationId === undefined || record.conversationId === childId)
    ? record
    : undefined;
}

async function findDetachedInvokeRecordInParent(
  profileRoot: string,
  parentSessionId: string,
  callId: string,
  nativeTaskId: string,
): Promise<InvokeRecord | undefined> {
  const childIds = await listDetachedChildIds(profileRoot, parentSessionId);
  if (childIds === undefined || childIds.length === 0) return undefined;
  const matches: Array<InvokeRecord & { readonly isSwarm: boolean }> = [];
  for (const childId of childIds) {
    const messages = await readInbox(profileRoot, childId).catch(() => undefined);
    // An unreadable or oversized sibling inbox could also claim this id, so uniqueness is unproven.
    if (messages === undefined) return undefined;
    const launchMessage = messages.find(
      (message) => detachedLaunchCall(message, parentSessionId)?.id === callId,
    );
    if (launchMessage === undefined) continue;
    const subagent = await readDetachedSubagent(profileRoot, parentSessionId, childId);
    if (subagent === undefined) return undefined;
    const call = launchMessage.sourceMetadata?.tool?.toolCall;
    const isSwarm = call?.name === "swarm";
    const argumentsJson = call?.argumentsJson;
    const parsedArgs =
      argumentsJson === undefined
        ? undefined
        : Option.getOrUndefined(decodeArgument(argumentsJson));
    const argLaunches = antigravitySubagentLaunches(parsedArgs);
    const descriptorLabel = swarmRoleLabel(subagent.subagentDescriptor?.role);
    const matchedLaunch =
      isSwarm && descriptorLabel !== undefined
        ? (argLaunches?.find((entry) => entry.role.startsWith(descriptorLabel)) ?? {
            role: descriptorLabel,
            prompt: launchMessage.content ?? argLaunches?.[0]?.prompt ?? "",
          })
        : argLaunches?.[0];
    matches.push({
      isSwarm,
      toolCallId: nativeTaskId,
      launches: [
        matchedLaunch ?? {
          role: descriptorLabel ?? subagent.subagentDescriptor?.role ?? "",
          prompt: launchMessage.content ?? "",
        },
      ],
      children: [{ conversationId: childId }],
    });
  }
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1 && matches.every((entry) => entry.isSwarm)) {
    const ordered = [...matches].sort((left, right) =>
      (left.launches[0]?.role ?? "").localeCompare(right.launches[0]?.role ?? "", undefined, {
        numeric: true,
      }),
    );
    return {
      toolCallId: nativeTaskId,
      launches: ordered.flatMap((entry) => entry.launches),
      children: ordered.flatMap((entry) => entry.children),
    };
  }
  return undefined;
}

/**
 * agy 1.5 records detached children under `subagents/` instead of a SQLite `INVOKE_SUBAGENT` step;
 * the child's own inbox carries the parent's launching `invoke_subagent` tool call id.
 */
async function findDetachedInvokeRecord(
  profileRoot: string,
  rootSessionId: string,
  nativeTaskId: string,
): Promise<InvokeRecord | undefined> {
  const direct = await findDetachedInvokeRecordInParent(
    profileRoot,
    rootSessionId,
    nativeTaskId,
    nativeTaskId,
  );
  if (direct !== undefined) return direct;
  if (nativeTaskId.startsWith("swarm:")) {
    const workerId = nativeTaskId.slice("swarm:".length);
    if (!NATIVE_ID.test(workerId)) return undefined;
    const swarmMembers = await readDiskSwarmMembersByConversationId(profileRoot, rootSessionId);
    const member = swarmMembers.get(workerId);
    if (member === undefined) return undefined;
    return {
      toolCallId: nativeTaskId,
      launches: [{ role: member.name.trim() ? `@${member.name.trim()}` : member.role, prompt: "" }],
      children: [{ conversationId: workerId }],
    };
  }
  const separator = nativeTaskId.indexOf(":");
  if (separator <= 0 || separator >= nativeTaskId.length - 1) return undefined;
  const parentSessionId = nativeTaskId.slice(0, separator);
  const callId = nativeTaskId.slice(separator + 1);
  if (
    parentSessionId === rootSessionId ||
    !NATIVE_ID.test(parentSessionId) ||
    !(await isDetachedDescendant(profileRoot, rootSessionId, parentSessionId))
  ) {
    return undefined;
  }
  return findDetachedInvokeRecordInParent(profileRoot, parentSessionId, callId, nativeTaskId);
}

const PENDING_REPLY_TAIL_BYTES = 64 * 1024;
const HIGH_PRIORITY_MESSAGE = "MESSAGE_PRIORITY_HIGH";
const LOW_PRIORITY_MESSAGE = "MESSAGE_PRIORITY_LOW";

const decodeReadReceipts = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Boolean)),
);

const decodeInboxPriorityMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      priority: Schema.optional(Schema.String),
    }),
  ),
);

/** Whether a high-priority message waits unread; `undefined` when the inbox cannot be read in full. */
async function readUnreadWakingInboxMessage(
  profileRoot: string,
  sessionId: string,
): Promise<boolean | undefined> {
  const directory = ["antigravity-acp", "brain", sessionId, ".system_generated", "messages"];
  const inbox = await antigravityManagedPath(profileRoot, directory, "directory");
  if (inbox === undefined) return false;
  const entries = await NodeFSP.readdir(inbox.path).catch(() => undefined);
  if (entries === undefined) return undefined;
  const messageNames = entries.filter((name) => name.endsWith(".json") && name !== "read.json");
  if (messageNames.length === 0) return false;
  if (messageNames.length > MAX_INBOX_DIRECTORY_FILES) return undefined;
  let readReceipts: Readonly<Record<string, boolean>> = {};
  if (entries.includes("read.json")) {
    const rawReceipts = await readManagedChildFile(inbox.path, "read.json");
    if (rawReceipts === undefined) return undefined;
    const decodedReceipts = decodeReadReceipts(rawReceipts);
    if (Option.isNone(decodedReceipts)) return undefined;
    readReceipts = decodedReceipts.value;
  }
  const unreadNames = messageNames.filter((name) => readReceipts[name.slice(0, -5)] !== true);
  if (unreadNames.length === 0) return false;
  if (unreadNames.length > MAX_MESSAGE_FILES) return undefined;
  let unreadable = false;
  for (const name of unreadNames) {
    const raw = await readManagedChildFile(inbox.path, name);
    const decoded = raw === undefined ? Option.none() : decodeInboxPriorityMessage(raw);
    if (Option.isNone(decoded)) {
      unreadable = true;
      continue;
    }
    if (decoded.value.id !== undefined && readReceipts[decoded.value.id] === true) continue;
    if (decoded.value.priority === HIGH_PRIORITY_MESSAGE) return true;
  }
  return unreadable ? undefined : false;
}

async function hasUnreadWakingInboxMessage(
  profileRoot: string,
  sessionId: string,
): Promise<boolean> {
  return (await readUnreadWakingInboxMessage(profileRoot, sessionId)) === true;
}

async function readLastTranscriptLine(
  profileRoot: string,
  sessionId: string,
): Promise<typeof TranscriptLine.Type | undefined> {
  const transcript = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl"],
    "file",
  );
  if (transcript === undefined) return undefined;
  const handle = await NodeFSP.open(
    transcript.path,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return undefined;
    for (const byteCap of [PENDING_REPLY_TAIL_BYTES, TRANSCRIPT_BYTE_CAP]) {
      const start = Math.max(0, stat.size - byteCap);
      const buffer = Buffer.alloc(stat.size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      let end = bytesRead;
      while (end > 0 && (buffer[end - 1] === 0x0a || buffer[end - 1] === 0x0d)) {
        end -= 1;
      }
      if (end === 0) {
        if (start === 0) return undefined;
        continue;
      }
      const trimmed = buffer.subarray(0, end);
      const lastNewline = trimmed.lastIndexOf(0x0a);
      if (lastNewline === -1 && start > 0) continue;
      const line = trimmed.toString("utf8", lastNewline + 1);
      return Option.getOrUndefined(decodeTranscriptLine(line));
    }
    return undefined;
  } finally {
    await handle.close();
  }
}

/**
 * agy keeps a stopped child ALIVE and resumes it only on a waking message, whatever its last step.
 * So a child is stopped when its newest step predates the stop notice and nothing woke it since.
 * `created_at` has whole seconds: a step in the notice's second, or an unreadable record, stays at work.
 */
async function stoppedByNotice(
  profileRoot: string,
  childId: string,
  childInbox: ReadonlyArray<ChildMessage>,
  stoppedAt: number | undefined,
  knownStep?: TranscriptStep,
): Promise<boolean> {
  if (stoppedAt === undefined) return false;
  const stoppedSecond = Math.floor(stoppedAt / 1000) * 1000;
  // A low-priority notice (e.g. its killed task's report) arrives after the stop without waking it.
  const wokenSince = childInbox.some(
    (message) =>
      message.priority !== LOW_PRIORITY_MESSAGE &&
      messageTime(message, Number.POSITIVE_INFINITY) >= stoppedSecond,
  );
  if (wokenSince) return false;
  const lastStep =
    knownStep ?? (await readLastTranscriptLine(profileRoot, childId).catch(() => undefined));
  const stepAt = parseTranscriptTimestamp(lastStep?.created_at);
  if (lastStep === undefined || stepAt === undefined) return false;
  if (DateTime.toEpochMillis(stepAt) >= stoppedSecond) return false;
  const unreadWake = await readUnreadWakingInboxMessage(profileRoot, childId).catch(
    () => undefined,
  );
  if (unreadWake !== false) return false;
  // A wake dequeued between the two reads leaves no unread message but appends a step.
  const stepAfterInbox = await readLastTranscriptLine(profileRoot, childId).catch(() => undefined);
  return (
    stepAfterInbox?.step_index === lastStep.step_index &&
    stepAfterInbox.type === lastStep.type &&
    stepAfterInbox.status === lastStep.status
  );
}

// A restart can leave a canceled worker marked working. Board messages alone cannot
// disprove that roster entry, so require a stop notice and check for a later wake.
async function stoppedSwarmWorker(
  profileRoot: string,
  childId: string,
  getParent: () => Promise<ParentInbox | null>,
  childInbox?: ReadonlyArray<ChildMessage>,
) {
  const step = await readLastTranscriptLine(profileRoot, childId).catch(() => undefined);
  if (step?.type !== "PLANNER_RESPONSE" || step.status !== "CANCELED") return false;
  const stoppedAt = (await getParent())?.stoppedAt;
  if (stoppedAt === undefined) return false;
  const messages = childInbox ?? (await readInbox(profileRoot, childId).catch(() => undefined));
  return messages !== undefined && stoppedByNotice(profileRoot, childId, messages, stoppedAt, step);
}

/**
 * The model named on the latest `PLANNER_RESPONSE` since the last user prompt in the session's
 * `transcript.jsonl` tail. agy reports the model it ran only there, not over ACP.
 */
export const readAntigravityExecutedModel = Effect.fn("readAntigravityExecutedModel")(
  function* (input: { readonly profileDirectory: string; readonly sessionId: string }) {
    if (!NATIVE_ID.test(input.sessionId)) return undefined;
    const read = async (): Promise<string | undefined> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return undefined;
      const transcript = await antigravityManagedPath(
        profileRoot,
        [
          "antigravity-acp",
          "brain",
          input.sessionId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ],
        "file",
      );
      if (transcript === undefined) return undefined;
      const handle = await NodeFSP.open(
        transcript.path,
        NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) return undefined;
        const start = Math.max(0, stat.size - TRANSCRIPT_BYTE_CAP);
        const buffer = Buffer.alloc(stat.size - start);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
        const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
        for (let index = lines.length - 1; index >= 0; index -= 1) {
          const step = Option.getOrUndefined(decodeTranscriptLine(lines[index]!));
          if (step === undefined) continue;
          if (step.type === "USER_INPUT") return undefined;
          const model = step.type === "PLANNER_RESPONSE" ? step.model?.trim() : undefined;
          if (model) return model;
        }
        return undefined;
      } finally {
        await handle.close();
      }
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => undefined));
  },
);

/**
 * True when `agy` has a high-priority wake queued in the session's inbox or already dequeued as
 * the trailing `SYSTEM_MESSAGE` step in `transcript.jsonl` with no `PLANNER_RESPONSE` yet.
 * Fails closed when records are missing, linked, or unreadable.
 */
export const readAntigravityPendingReply = Effect.fn("readAntigravityPendingReply")(
  function* (input: { readonly profileDirectory: string; readonly sessionId: string }) {
    if (!NATIVE_ID.test(input.sessionId)) return false;
    const read = async (): Promise<boolean> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return false;
      if (await hasUnreadWakingInboxMessage(profileRoot, input.sessionId)) return true;
      const lastStep = await readLastTranscriptLine(profileRoot, input.sessionId);
      if (lastStep === undefined || lastStep.type !== "SYSTEM_MESSAGE") return false;
      return (
        lastStep.content === undefined ||
        lastStep.content.includes(`priority=${HIGH_PRIORITY_MESSAGE}`) ||
        !lastStep.content.includes(`priority=${LOW_PRIORITY_MESSAGE}`)
      );
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => false));
  },
);

interface AntigravityChildrenAtWork {
  readonly atWork: ReadonlyArray<string>;
  readonly descendantOnlyAtWork?: ReadonlyArray<string>;
  readonly parked: ReadonlyArray<string>;
  readonly ended: ReadonlyArray<string>;
  readonly workerIds?: ReadonlyMap<string, ReadonlyArray<string>>;
}

/**
 * agy 1.5 children outlive their launch call and report no end: one is done once its message or idle
 * notice is in the parent's inbox or its record says killed. `atWork` holds the launch ids of the rest,
 * `parked` those of live swarm workers on `swarm_wait`, and `ended` those whose records say every
 * worker was killed or stopped. All are empty when the records prove nothing.
 */
export const readAntigravityChildrenAtWork = Effect.fn("readAntigravityChildrenAtWork")(
  function* (input: {
    readonly profileDirectory: string;
    readonly rootSessionId: string;
    readonly toolCallIds: ReadonlyArray<string>;
    readonly childSessionIds?: ReadonlyMap<string, ReadonlyArray<string>>;
    readonly parkedChildrenOnly?: boolean;
    readonly parkedTaskIds?: ReadonlyArray<string>;
    readonly reconcileToken?: object | undefined;
  }) {
    const nothing: AntigravityChildrenAtWork = { atWork: [], parked: [], ended: [] };
    if (!NATIVE_ID.test(input.rootSessionId) || input.toolCallIds.length === 0) return nothing;
    const read = async (): Promise<AntigravityChildrenAtWork> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return nothing;
      const taskIdsByChildSessionId = new Map<string, Array<string>>();
      const workerIds = new Map<string, Array<string>>();
      const dead = new Set<string>();
      const requestedTaskIds = new Set(input.toolCallIds);
      for (const taskId of input.toolCallIds) {
        const ids =
          input.childSessionIds?.get(taskId) ??
          (taskId.startsWith("swarm:") ? [taskId.slice(6)] : []);
        for (const id of ids) {
          if (!NATIVE_ID.test(id)) continue;
          const tasks = taskIdsByChildSessionId.get(id) ?? [];
          tasks.push(taskId);
          taskIdsByChildSessionId.set(id, tasks);
        }
        if (input.parkedChildrenOnly || input.parkedTaskIds?.includes(taskId)) {
          workerIds.set(taskId, [...ids]);
        }
      }
      const directTaskIds = (childId: string) => taskIdsByChildSessionId.get(childId) ?? [];
      const rememberWorker = (taskId: string, childId: string) => {
        const ids = workerIds.get(taskId) ?? [];
        if (!ids.includes(childId)) ids.push(childId);
        workerIds.set(taskId, ids);
      };
      const parkedTaskIds = new Set(input.parkedTaskIds);
      const atWork = new Set<string>();
      const selfAtWork = new Set<string>();
      const parked = new Set<string>();
      const ended = new Set<string>();

      if (input.parkedChildrenOnly === true) {
        const swarmMembers = await readDiskSwarmMembersByConversationId(
          profileRoot,
          input.rootSessionId,
        );
        if (swarmMembers.size === 0) return nothing;
        const getParent = parentInboxReader(profileRoot, input.rootSessionId);
        for (const [convId, member] of swarmMembers) {
          if (!taskIdsByChildSessionId.has(convId)) continue;
          const direct = directTaskIds(convId);
          if (member.killed || member.stopped) {
            dead.add(convId);
            for (const taskId of direct) ended.add(taskId);
            continue;
          }
          if (!member.parked && !member.working) continue;
          const subagent = await readDetachedSubagent(profileRoot, input.rootSessionId, convId);
          if (
            subagent?.state === "SUBAGENT_STATE_KILLED" ||
            (member.working && (await stoppedSwarmWorker(profileRoot, convId, getParent)))
          ) {
            dead.add(convId);
            for (const taskId of direct) ended.add(taskId);
            continue;
          }
          const matched = member.parked ? parked : atWork;
          for (const taskId of direct) {
            rememberWorker(taskId, convId);
            matched.add(taskId);
          }
        }
        return {
          atWork: [...atWork],
          parked: [...parked].filter((taskId) => !atWork.has(taskId)),
          ended: [...ended].filter(
            (taskId) =>
              !atWork.has(taskId) &&
              !parked.has(taskId) &&
              (workerIds.get(taskId)?.every((id) => dead.has(id)) ?? true),
          ),
          ...(workerIds.size > 0 ? { workerIds } : {}),
        };
      }

      const directIds = new Set(
        [...taskIdsByChildSessionId.values()]
          .flat()
          .concat(input.toolCallIds.filter((taskId) => taskId.startsWith("swarm:"))),
      );
      // A dead worker's inbox only matters when some requested task has no known child session yet.
      const readKilledInboxes = input.toolCallIds.some((taskId) => !directIds.has(taskId));
      const { nodes, rootHasRecords } = await cachedScanDetachedSubagentTree(
        profileRoot,
        input.rootSessionId,
        {
          skipInboxForKilled: new Set(taskIdsByChildSessionId.keys()),
          readKilledInboxes,
          reconcileToken: input.reconcileToken,
        },
      );
      if (!rootHasRecords) return nothing;

      const collect = (list: ReadonlyArray<ScannedDetachedSubagent>) => {
        for (const node of list) {
          const direct = directTaskIds(node.childSessionId);
          const matchedTaskIds = new Set<string>(direct);
          if (node.nativeTaskId !== undefined && requestedTaskIds.has(node.nativeTaskId)) {
            if (!(
              node.swarmMember === undefined &&
              (node.launchName === "swarm" || parkedTaskIds.has(node.nativeTaskId))
            )) {
              matchedTaskIds.add(node.nativeTaskId);
            }
          }
          // A parked worker the roster does not list (unreadable or malformed) proves nothing.
          if (
            node.swarmMember === undefined &&
            direct.some((taskId) => parkedTaskIds.has(taskId))
          ) {
            collect(node.children);
            continue;
          }
          if (node.ended) {
            dead.add(node.childSessionId);
            for (const taskId of matchedTaskIds) ended.add(taskId);
          } else if (node.atWork) {
            for (const taskId of matchedTaskIds) {
              if (node.swarmMember !== undefined) rememberWorker(taskId, node.childSessionId);
              atWork.add(taskId);
              if (node.selfWorking) selfAtWork.add(taskId);
            }
          } else if (node.parked) {
            for (const taskId of matchedTaskIds) {
              if (node.swarmMember !== undefined) rememberWorker(taskId, node.childSessionId);
              parked.add(taskId);
            }
          }
          collect(node.children);
        }
      };
      collect(nodes);

      const descendantOnlyAtWork = [...atWork].filter((taskId) => !selfAtWork.has(taskId));
      // One launch can add several workers; the task is at work while any of them is.
      return {
        atWork: [...atWork],
        ...(descendantOnlyAtWork.length > 0 ? { descendantOnlyAtWork } : {}),
        parked: [...parked].filter((taskId) => !atWork.has(taskId)),
        ended: [...ended].filter(
          (taskId) =>
            !atWork.has(taskId) &&
            !parked.has(taskId) &&
            (workerIds.get(taskId)?.every((id) => dead.has(id)) ?? true),
        ),
        ...(workerIds.size > 0 ? { workerIds } : {}),
      };
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => nothing));
  },
);

export interface AntigravityDiscoveredSubagent {
  readonly nativeTaskId: string;
  readonly childSessionId: string;
  readonly parentSessionId?: string | undefined;
  readonly parentNativeTaskId?: string | undefined;
  readonly title: string;
  readonly prompt: string;
  readonly parked: boolean;
  readonly status?: "running" | "idle" | "interrupted" | undefined;
  readonly selfWorking?: boolean | undefined;
  readonly activityToken?: string | undefined;
}

function flattenDetachedSubagentTree(
  nodes: ReadonlyArray<ScannedDetachedSubagent>,
  includeSettled: boolean,
): ReadonlyArray<AntigravityDiscoveredSubagent> {
  const out: Array<
    Omit<AntigravityDiscoveredSubagent, "parked" | "status" | "selfWorking" | "activityToken"> & {
      parked: boolean;
      status?: "running" | "idle" | "interrupted" | undefined;
      selfWorking?: boolean | undefined;
      activityToken?: string | undefined;
    }
  > = [];
  const visit = (list: ReadonlyArray<ScannedDetachedSubagent>) => {
    const launchByTaskId = new Map<string, (typeof out)[number]>();
    for (const node of list) {
      if (node.nativeTaskId === undefined) {
        visit(node.children);
        continue;
      }
      if (!includeSettled && !node.atWork && !node.parked) {
        visit(node.children);
        continue;
      }
      const existing = launchByTaskId.get(node.nativeTaskId);
      if (existing !== undefined) {
        // One `swarm add` can launch several workers that share a task; parked only if all are.
        if (node.atWork) {
          existing.parked = false;
          if (includeSettled) existing.status = "running";
        } else if (node.parked) {
          existing.parked &&= true;
          if (includeSettled && existing.status === "interrupted") existing.status = "idle";
        } else if (includeSettled && existing.status === "interrupted" && node.status === "idle") {
          existing.status = "idle";
        }
        if (includeSettled && node.selfWorking) {
          existing.selfWorking = true;
        }
        if (includeSettled && node.activityToken !== undefined) {
          existing.activityToken =
            existing.activityToken === undefined
              ? node.activityToken
              : `${existing.activityToken}|${node.activityToken}`;
        }
        visit(node.children);
        continue;
      }
      const { title, prompt } = describeScannedDetachedSubagent(node);
      const entry: (typeof out)[number] = {
        nativeTaskId: node.nativeTaskId,
        childSessionId: node.childSessionId,
        ...(node.depth > 0 ? { parentSessionId: node.parentSessionId } : {}),
        ...(node.depth > 0 && node.parentNativeTaskId !== null
          ? { parentNativeTaskId: node.parentNativeTaskId }
          : {}),
        title,
        prompt,
        parked: node.parked,
        ...(includeSettled ? { status: node.status, selfWorking: node.selfWorking } : {}),
        ...(includeSettled && node.activityToken !== undefined
          ? { activityToken: node.activityToken }
          : {}),
      };
      launchByTaskId.set(node.nativeTaskId, entry);
      out.push(entry);
      visit(node.children);
    }
  };
  visit(nodes);
  return out;
}

/**
 * `invoke_subagent` children and swarm workers of the session still alive (recursively up to
 * `MAX_DESCENDANT_DEPTH`), keyed by their launching tool call id and ordered parent-before-child.
 * `parked` marks a launch whose workers all wait on `swarm_wait`.
 */
export const readAntigravityDetachedChildrenAtWork = Effect.fn(
  "readAntigravityDetachedChildrenAtWork",
)(function* (input: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  readonly reconcileToken?: object | undefined;
}) {
  if (!NATIVE_ID.test(input.rootSessionId)) return [];
  const read = async () => {
    const profileRoot = await antigravityProfileRoot(input.profileDirectory);
    if (profileRoot === undefined) return [];
    const { nodes } = await cachedScanDetachedSubagentTree(profileRoot, input.rootSessionId, {
      readKilledInboxes: false,
      reconcileToken: input.reconcileToken,
    });
    return flattenDetachedSubagentTree(nodes, false);
  };
  return yield* Effect.tryPromise({
    try: read,
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  }).pipe(Effect.orElseSucceed(() => []));
});

/**
 * Full detached subagent tree on disk (both live and settled nodes, recursively up to
 * `MAX_DESCENDANT_DEPTH`), ordered parent-before-child for cold-start / `session/resume`
 * rehydration and fast nested child discovery.
 */
export const readAntigravitySubagentTree = Effect.fn("readAntigravitySubagentTree")(
  function* (input: {
    readonly profileDirectory: string;
    readonly rootSessionId: string;
    readonly reconcileToken?: object | undefined;
  }) {
    if (!NATIVE_ID.test(input.rootSessionId)) return [];
    const read = async () => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return [];
      const { nodes } = await cachedScanDetachedSubagentTree(profileRoot, input.rootSessionId, {
        readKilledInboxes: true,
        reconcileToken: input.reconcileToken,
      });
      return flattenDetachedSubagentTree(nodes, true);
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => []));
  },
);

interface WorkerTranscriptProgress {
  readonly bytes: number;
  readonly lastStepIndex: number;
  readonly hasOpenToolCall: boolean;
  /** A command the worker started is still running, also while the worker is parked. */
  readonly hasRunningCommand: boolean;
  /** A running command with no timestamp, which counts as progress but holds nothing. */
  readonly hasUntimedRunningCommand: boolean;
}

async function readWorkerTranscriptProgress(
  profileRoot: string,
  conversationId: string,
  agentStartedAt: number,
): Promise<WorkerTranscriptProgress | undefined> {
  const empty = {
    lastStepIndex: -1,
    hasOpenToolCall: false,
    hasRunningCommand: false,
    hasUntimedRunningCommand: false,
  };
  const transcript = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"],
    "file",
  );
  // A missing or unverifiable transcript gives a constant token, which never extends the deadline.
  if (transcript === undefined) return { bytes: 0, ...empty };
  const handle = await NodeFSP.open(
    transcript.path,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    if (stat.size === 0) return { bytes: 0, ...empty };
    const tailStart = Math.max(0, stat.size - TRANSCRIPT_BYTE_CAP);
    const readStart = Math.max(0, tailStart - 1);
    const buffer = Buffer.alloc(stat.size - readStart);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readStart);
    const bytes = buffer.subarray(0, bytesRead);
    let lineStart = 0;
    if (tailStart > 0) {
      const newline = bytes.indexOf(0x0a);
      if (newline === -1) {
        return { bytes: stat.size, ...empty };
      }
      lineStart = newline + 1;
    }
    const steps = bytes
      .toString("utf8", lineStart)
      .split("\n")
      .flatMap((line) => {
        const decoded = decodeTranscriptLine(line);
        return Option.isSome(decoded) ? [decoded.value] : [];
      });
    const lastStepIndex = steps.at(-1)?.step_index ?? -1;
    const resultSteps: Array<TranscriptStep> = [];
    let planner: TranscriptStep | undefined;
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const step = steps[index]!;
      if (step.type === "CHECKPOINT") continue;
      if (!NON_TOOL_RESULT_STEP_TYPES.has(step.type)) {
        resultSteps.unshift(step);
        continue;
      }
      if (step.type === "PLANNER_RESPONSE") planner = step;
      break;
    }
    // Results pair 1-to-1 with the planner's calls in order. `swarm_wait` waits on peers and
    // holds nothing. Without its planner in the tail a result's call is unknown. A call planned
    // before the current agent process started died with it; an untimed one only counts as progress.
    const calls = planner?.tool_calls ?? [];
    const current = planner !== undefined && recordedSince(planner, agentStartedAt);
    const hasOpenToolCall =
      current &&
      calls.some((call, callIndex) => {
        if (call.name === "swarm_wait") return false;
        const result = resultSteps[callIndex];
        return result === undefined || isRunningStep(result);
      });
    const runsCommand = calls.some((call, callIndex) => {
      const result = resultSteps[callIndex];
      return call.name === "run_command" && result !== undefined && isRunningStep(result);
    });
    return {
      bytes: stat.size,
      lastStepIndex,
      hasOpenToolCall,
      hasRunningCommand: (current && runsCommand) || hasLiveBackgroundTask(steps, agentStartedAt),
      hasUntimedRunningCommand: runsCommand && planner?.created_at === undefined,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Native swarm work the watchdog cannot see over ACP. A worker the roster marks working counts by
 * its transcript progress and open tool call; any live worker counts while a command it started
 * runs. A parked roster entry alone reports nothing. Fails closed to `undefined`.
 */
export const readAntigravityPromptBackgroundActivity = Effect.fn(
  "readAntigravityPromptBackgroundActivity",
)(function* (input: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  /** Clock millis when the current agent process started. */
  readonly agentStartedAt: number;
}): Effect.fn.Return<AcpPromptBackgroundActivity | undefined> {
  if (!NATIVE_ID.test(input.rootSessionId)) return undefined;
  const read = async (): Promise<AcpPromptBackgroundActivity | undefined> => {
    const profileRoot = await antigravityProfileRoot(input.profileDirectory);
    if (profileRoot === undefined) return undefined;
    const swarmMembers = await readDiskSwarmMembersByConversationId(
      profileRoot,
      input.rootSessionId,
    );
    const memberIds = [...swarmMembers.entries()]
      .flatMap(([conversationId, member]) =>
        member.killed || member.stopped ? [] : [conversationId],
      )
      .sort();
    if (memberIds.length === 0 || memberIds.length > MAX_DETACHED_CHILDREN) return undefined;
    const transcripts: Array<[string, WorkerTranscriptProgress]> = [];
    for (const conversationId of memberIds) {
      const subagent = await readDetachedSubagent(profileRoot, input.rootSessionId, conversationId);
      if (subagent?.state === "SUBAGENT_STATE_KILLED") continue;
      const transcript = await readWorkerTranscriptProgress(
        profileRoot,
        conversationId,
        input.agentStartedAt,
      ).catch(() => undefined);
      if (transcript !== undefined) transcripts.push([conversationId, transcript]);
    }
    // A worker woken during the reads counts; one parked in both samples stays inert.
    const latestMembers = await readDiskSwarmMembersByConversationId(
      profileRoot,
      input.rootSessionId,
    );
    let holdsDeadline = false;
    let atWork = false;
    const progressTokens: Array<string> = [];
    for (const [conversationId, transcript] of transcripts) {
      const working =
        swarmMembers.get(conversationId)?.working === true ||
        latestMembers.get(conversationId)?.working === true;
      const tracked = working || transcript.hasUntimedRunningCommand;
      if (!tracked && !transcript.hasRunningCommand) continue;
      atWork = true;
      holdsDeadline ||= transcript.hasRunningCommand || (working && transcript.hasOpenToolCall);
      if (tracked) {
        progressTokens.push(`${conversationId}:${transcript.bytes}:${transcript.lastStepIndex}`);
      }
    }
    if (!atWork) return undefined;
    return { holdsDeadline, progressTokens };
  };
  return yield* Effect.tryPromise({
    try: read,
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  }).pipe(Effect.orElseSucceed(() => undefined));
});

/**
 * Authoritative live non-daemon background command state for the root session.
 * Scans `transcript.jsonl` incrementally from byte 0 (so long sessions >256 KiB never lose an
 * earlier task's start record or `IsDaemon` flag) and stats each live task's `.log` file.
 * Returns `undefined` when the transcript is missing, linked, unreadable, or exceeds the scan cap.
 */
export const readAntigravityBackgroundCommandActivity = Effect.fn(
  "readAntigravityBackgroundCommandActivity",
)(function* (input: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  readonly agentStartedAt: number;
}): Effect.fn.Return<AcpBackgroundCommandActivity | undefined> {
  if (!NATIVE_ID.test(input.rootSessionId)) return undefined;
  const read = async (): Promise<AcpBackgroundCommandActivity | undefined> => {
    const profileRoot = await antigravityProfileRoot(input.profileDirectory);
    if (profileRoot === undefined) return undefined;
    const transcript = await antigravityManagedPath(
      profileRoot,
      [
        "antigravity-acp",
        "brain",
        input.rootSessionId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ],
      "file",
    );
    if (transcript === undefined) return undefined;
    const handle = await NodeFSP.open(
      transcript.path,
      NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
    );
    let cursor: TranscriptBackgroundTaskCursor;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_BACKGROUND_TRANSCRIPT_SCAN_BYTES) return undefined;
      if (stat.size === 0) return { tasks: new Map(), terminatedTasks: new Map() };
      const existing = backgroundTranscriptCursors.get(transcript.path);
      let reusable = false;
      if (
        existing !== undefined &&
        existing.dev === stat.dev &&
        existing.ino === stat.ino &&
        existing.offset <= stat.size
      ) {
        if (existing.offset === 0) {
          reusable = true;
        } else {
          const anchorLen = existing.anchor.length;
          const probe = Buffer.alloc(anchorLen);
          const { bytesRead } = await handle.read(probe, 0, anchorLen, existing.offset - anchorLen);
          reusable = bytesRead === anchorLen && sameBytes(probe, existing.anchor);
        }
      }
      if (reusable && existing !== undefined) {
        cursor = existing;
        // Refresh LRU order.
        backgroundTranscriptCursors.delete(transcript.path);
        backgroundTranscriptCursors.set(transcript.path, cursor);
      } else {
        cursor = {
          dev: stat.dev,
          ino: stat.ino,
          offset: 0,
          anchor: new Uint8Array(0),
          calls: [],
          resultIndex: 0,
          live: new Map(),
          terminated: new Map(),
        };
        if (backgroundTranscriptCursors.size >= MAX_CACHED_BACKGROUND_CURSORS) {
          const oldest = backgroundTranscriptCursors.keys().next().value;
          if (oldest !== undefined) backgroundTranscriptCursors.delete(oldest);
        }
        backgroundTranscriptCursors.set(transcript.path, cursor);
      }
      // Split on raw 0x0A bytes before UTF-8 decoding so multi-byte characters straddling
      // 64 KiB chunks or partial EOF writes are never corrupted into replacement characters.
      const pendingParts: Array<Buffer> = [];
      if (cursor.offset < stat.size) {
        const chunk = Buffer.alloc(
          Math.min(BACKGROUND_TRANSCRIPT_CHUNK_BYTES, stat.size - cursor.offset),
        );
        let position = cursor.offset;
        let lastCompleteOffset = cursor.offset;
        while (position < stat.size) {
          const chunkStart = position;
          const toRead = Math.min(chunk.length, stat.size - position);
          const { bytesRead } = await handle.read(chunk, 0, toRead, position);
          if (bytesRead <= 0) break;
          position += bytesRead;
          let lineStart = 0;
          while (lineStart < bytesRead) {
            const newlineIndex = chunk.indexOf(0x0a, lineStart);
            if (newlineIndex === -1 || newlineIndex >= bytesRead) {
              pendingParts.push(Buffer.from(chunk.subarray(lineStart, bytesRead)));
              break;
            }
            const segment = chunk.subarray(lineStart, newlineIndex);
            const line =
              pendingParts.length === 0
                ? segment.toString("utf8")
                : Buffer.concat([...pendingParts, segment]).toString("utf8");
            pendingParts.length = 0;
            lastCompleteOffset = chunkStart + newlineIndex + 1;
            lineStart = newlineIndex + 1;
            if (line.trim().length === 0) continue;
            const decoded = decodeTranscriptLine(line);
            if (Option.isSome(decoded)) applyBackgroundTaskStep(cursor, decoded.value);
          }
        }
        if (lastCompleteOffset > cursor.offset) {
          cursor.offset = lastCompleteOffset;
          const anchorLen = Math.min(BACKGROUND_TRANSCRIPT_ANCHOR_BYTES, lastCompleteOffset);
          const anchorBuf = Buffer.alloc(anchorLen);
          const { bytesRead } = await handle.read(
            anchorBuf,
            0,
            anchorLen,
            lastCompleteOffset - anchorLen,
          );
          cursor.anchor = new Uint8Array(anchorBuf.subarray(0, bytesRead));
        }
      }
      // If the trailing line has no newline yet, parse it ephemerally without advancing offset.
      const snapshotLive = new Map(cursor.live);
      const snapshotTerminated = new Map(cursor.terminated);
      if (pendingParts.length > 0) {
        const trailing = Buffer.concat(pendingParts).toString("utf8");
        if (trailing.trim().length > 0) {
          const decoded = decodeTranscriptLine(trailing);
          if (Option.isSome(decoded)) {
            const temp = {
              calls: cursor.calls,
              resultIndex: cursor.resultIndex,
              live: snapshotLive,
              terminated: snapshotTerminated,
            };
            applyBackgroundTaskStep(temp, decoded.value);
          }
        }
      }
      const tasks = new Map<string, AcpBackgroundCommandTaskProgress>();
      const terminatedTasks = new Map<string, AcpTerminatedBackgroundCommandTask>();
      const prefix = `${input.rootSessionId}/`;
      // Preserve chronological start order so concurrent duplicate commands bind 1-to-1.
      const liveOrdered = [...snapshotLive.entries()].toSorted(
        ([, left], [, right]) => left.createdAtMs - right.createdAtMs,
      );
      for (const [fullId, entry] of liveOrdered) {
        if (entry.isDaemon || entry.createdAtMs < input.agentStartedAt) continue;
        const taskName = fullId.startsWith(prefix) ? fullId.slice(prefix.length) : fullId;
        if (!BACKGROUND_TASK_LOG_NAME.test(taskName)) continue;
        const logFile = await antigravityManagedPath(
          profileRoot,
          [
            "antigravity-acp",
            "brain",
            input.rootSessionId,
            ".system_generated",
            "tasks",
            `${taskName}.log`,
          ],
          "file",
        );
        tasks.set(taskName, {
          token:
            logFile === undefined
              ? "none"
              : `${logFile.info.size}:${Math.trunc(logFile.info.mtimeMs)}`,
          ...(entry.command === undefined ? {} : { command: entry.command }),
        });
      }
      for (const [fullId, entry] of snapshotTerminated) {
        if (entry.isDaemon || entry.createdAtMs < input.agentStartedAt) continue;
        const taskName = fullId.startsWith(prefix) ? fullId.slice(prefix.length) : fullId;
        if (!BACKGROUND_TASK_LOG_NAME.test(taskName)) continue;
        terminatedTasks.set(
          taskName,
          entry.command === undefined ? {} : { command: entry.command },
        );
      }
      return { tasks, terminatedTasks };
    } finally {
      await handle.close();
    }
  };
  return yield* Effect.tryPromise({
    try: read,
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  }).pipe(Effect.orElseSucceed(() => undefined));
});
