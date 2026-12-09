// @effect-diagnostics nodeBuiltinImport:off -- reads unlinked Antigravity inbox & roster files with O_NOFOLLOW.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { antigravityManagedPath } from "./AntigravityProfilePaths.ts";
import {
  antigravitySubagentLaunches,
  MAX_STEP_BYTES,
  NATIVE_ID,
  type InvokeRecord,
} from "./AntigravityStepProto.ts";
import { decodeArgument } from "./AntigravityTranscriptProjection.ts";

const MAX_MESSAGE_FILES = 8_192;
const MAX_INBOX_DIRECTORY_FILES = 16_384;
export const MAX_DETACHED_CHILDREN = 1_024;
const INBOX_READ_CONCURRENCY = 32;
export const HIGH_PRIORITY_MESSAGE = "MESSAGE_PRIORITY_HIGH";
export const LOW_PRIORITY_MESSAGE = "MESSAGE_PRIORITY_LOW";

const decodeChildMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      sender: Schema.String,
      timestamp: Schema.optional(Schema.String),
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

export type ChildMessage = Option.Option.Value<ReturnType<typeof decodeChildMessage>>;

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

export interface DiskSwarmMember {
  readonly name: string;
  readonly role: string;
  readonly killed: boolean;
  readonly parked: boolean;
  readonly stopped: boolean;
}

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
export async function readInbox(
  profileRoot: string,
  conversationId: string,
): Promise<ReadonlyArray<ChildMessage>> {
  const messages: Array<ChildMessage> = [];
  await forEachInboxMessage(profileRoot, conversationId, (message) => {
    messages.push(message);
  });
  return messages;
}

export async function listDetachedChildIds(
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

export function detachedLaunchCall(message: ChildMessage, rootSessionId: string) {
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

/** Latest report per child in the parent's inbox; an undated report counts as the latest. */
export async function readLastReportTimes(profileRoot: string, rootSessionId: string) {
  const reported = new Map<string | undefined, number>();
  await forEachInboxMessage(profileRoot, rootSessionId, (message) => {
    // A child that ends its turn without send_message is reported by the runtime's
    // "has gone idle" notice, which names the child only in its metadata.
    const childId =
      message.sender === "system" ? message.sourceMetadata?.conversationId : message.sender;
    const time = messageTime(message, Number.POSITIVE_INFINITY);
    reported.set(childId, Math.max(reported.get(childId) ?? Number.NEGATIVE_INFINITY, time));
  });
  return reported;
}

/** A reported child is at work again once the parent writes to it (e.g. `send_message`) after its report. */
export function instructedSinceReport(
  reported: ReadonlyMap<string | undefined, number>,
  childId: string,
  childInbox: ReadonlyArray<ChildMessage>,
  rootSessionId: string,
) {
  const lastReport = reported.get(childId);
  if (lastReport === undefined) return true;
  return childInbox.some(
    (message) =>
      message.sender === rootSessionId &&
      messageTime(message, Number.NEGATIVE_INFINITY) > lastReport,
  );
}

function swarmRoleLabel(descriptorRole: string | undefined): string | undefined {
  const trimmed = descriptorRole?.trim() ?? "";
  const match = /^Swarm Worker \((.+)\)$/.exec(trimmed);
  return match?.[1] !== undefined ? `@${match[1].trim()}` : undefined;
}

export async function readDiskSwarmMembersByConversationId(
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
    if (convId === undefined || !NATIVE_ID.test(convId)) continue;
    const role = member.role ?? "worker";
    if (role === "coordinator") continue;
    const killed =
      member.killed === true || member.desired_state === "KILLED" || member.phase === "KILLED";
    const stopped = member.desired_state === "STOPPED" || member.phase === "STOPPED";
    const parked = member.wake_mode === "mentions" || member.wake_mode === "anything";
    byConversation.set(convId, { name, role, killed, parked, stopped });
  }
  return byConversation;
}

export async function readDetachedSubagent(
  profileRoot: string,
  rootSessionId: string,
  childId: string,
) {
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

/**
 * agy 1.5 records detached children under `subagents/` instead of a SQLite `INVOKE_SUBAGENT` step;
 * the child's own inbox carries the parent's launching `invoke_subagent` tool call id.
 */
export async function findDetachedInvokeRecord(
  profileRoot: string,
  rootSessionId: string,
  nativeTaskId: string,
): Promise<InvokeRecord | undefined> {
  const childIds = await listDetachedChildIds(profileRoot, rootSessionId);
  if (childIds === undefined || childIds.length === 0) return undefined;
  const matches: Array<InvokeRecord & { readonly isSwarm: boolean }> = [];
  for (const childId of childIds) {
    const messages = await readInbox(profileRoot, childId).catch(() => undefined);
    // An unreadable or oversized sibling inbox could also claim this id, so uniqueness is unproven.
    if (messages === undefined) return undefined;
    const launchMessage = messages.find(
      (message) => detachedLaunchCall(message, rootSessionId)?.id === nativeTaskId,
    );
    if (launchMessage === undefined) continue;
    const subagent = await readDetachedSubagent(profileRoot, rootSessionId, childId);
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

export async function hasUnreadWakingInboxMessage(
  profileRoot: string,
  sessionId: string,
): Promise<boolean> {
  const directory = ["antigravity-acp", "brain", sessionId, ".system_generated", "messages"];
  const inbox = await antigravityManagedPath(profileRoot, directory, "directory");
  if (inbox === undefined) return false;
  const entries = await NodeFSP.readdir(inbox.path).catch(() => undefined);
  if (entries === undefined) return false;
  const messageNames = entries.filter((name) => name.endsWith(".json") && name !== "read.json");
  if (messageNames.length === 0 || messageNames.length > MAX_INBOX_DIRECTORY_FILES) return false;
  let readReceipts: Readonly<Record<string, boolean>> = {};
  if (entries.includes("read.json")) {
    const rawReceipts = await readManagedChildFile(inbox.path, "read.json");
    if (rawReceipts === undefined) return false;
    const decodedReceipts = decodeReadReceipts(rawReceipts);
    if (Option.isNone(decodedReceipts)) return false;
    readReceipts = decodedReceipts.value;
  }
  const unreadNames = messageNames.filter((name) => readReceipts[name.slice(0, -5)] !== true);
  if (unreadNames.length === 0 || unreadNames.length > MAX_MESSAGE_FILES) return false;
  for (const name of unreadNames) {
    const raw = await readManagedChildFile(inbox.path, name);
    if (raw === undefined) continue;
    const decoded = decodeInboxPriorityMessage(raw);
    if (Option.isNone(decoded)) continue;
    if (decoded.value.id !== undefined && readReceipts[decoded.value.id] === true) continue;
    if (decoded.value.priority === HIGH_PRIORITY_MESSAGE) return true;
  }
  return false;
}
